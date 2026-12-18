import {pipeline} from "node:stream/promises";
import {APIError, isAPIError, logger, type StorageAdapter} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";

import {checkUploadBytes, hasByteCheck, MISMATCH_TITLE} from "../fileSniff";
import {refuseHeif, storableUploadBytes} from "../imageMetadata";
import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkDocument} from "./documentLinkTypes";
import {recordRequiredLinkEvent, refuseLink} from "./linkAudit";
import {sha256} from "./linkSecrets";
import {statusOf} from "./linkView";
import {errorNameOf} from "./logSafe";

const SESSION_SCHEME = "DocumentLink ";

const sessionFromRequest = (req: express.Request): string | undefined => {
  const header = req.get("authorization");
  if (!header?.startsWith(SESSION_SCHEME)) {
    return undefined;
  }
  const session = header.slice(SESSION_SCHEME.length).trim();
  return session.length > 0 ? session : undefined;
};

const sessionRequired = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 401, title: "Session required"});

const findLinkBySession = async (session: string | undefined): Promise<DocumentLinkDocument> => {
  if (!session) {
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 401,
      title: "Session required",
    });
  }
  const link = await DocumentLink.findOneOrNone({
    sessionDigest: sha256(session),
    sessionExpiresAt: {$gt: DateTime.now().toJSDate()},
  });
  if (!link) {
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 401,
      title: "Session required",
    });
  }
  return link;
};

// One atomic update claims a use, so two downloads racing for the last use cannot both win.
const claimUse = async (link: DocumentLinkDocument, req: express.Request): Promise<void> => {
  const claimed = await DocumentLink.findOneAndUpdate(
    {
      _id: link._id,
      $or: [{maxDownloads: null}, {$expr: {$lt: ["$downloadCount", "$maxDownloads"]}}],
      expiresAt: {$gt: DateTime.now().toJSDate()},
      lockedAt: null,
      revokedAt: null,
      sessionDigest: link.sessionDigest,
      sessionExpiresAt: {$gt: DateTime.now().toJSDate()},
    },
    {$inc: {downloadCount: 1}}
  );
  if (!claimed) {
    const current = (await DocumentLink.findById(link._id)) ?? link;
    const currentStatus = statusOf(current);
    // Still active means the session ended after the check, so the caller signs in again.
    if (currentStatus === "active") {
      throw sessionRequired();
    }
    await refuseLink({link: current, req, status: currentStatus});
  }
};

const wrongLinkType = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 400, title: "Wrong link type"});

const undoClaim = async (link: DocumentLinkDocument): Promise<void> => {
  await DocumentLink.updateOne({_id: link._id}, {$inc: {downloadCount: -1}});
};

export const contentDisposition = (fileName: string): string => {
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename*=UTF-8''${encoded}`;
};

export const streamLinkedFile = async ({
  req,
  res,
  store,
}: {
  req: express.Request;
  res: express.Response;
  store: StorageAdapter;
}): Promise<void> => {
  const link = await findLinkBySession(sessionFromRequest(req));
  if (link.kind !== "share") {
    throw wrongLinkType();
  }
  await claimUse(link, req);
  try {
    const head = await store.head({key: link.storageKey});
    if (!head) {
      throw new APIError({
        disableExternalErrorTracking: true,
        status: 404,
        title: "File not found",
      });
    }
    // A replaced file was never shared with this recipient, so it is not served.
    if (link.sharedVersion && head.updated !== link.sharedVersion) {
      await refuseLink({link, req, status: "revoked"});
    }
    await recordRequiredLinkEvent({
      linkId: String(link._id),
      recipientEmail: link.recipientEmail,
      req,
      shareAction: "downloaded",
    });
    res.setHeader("Content-Type", head.contentType ?? "application/octet-stream");
    res.setHeader("Content-Disposition", contentDisposition(link.fileName));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Length", String(head.size));
  } catch (error: unknown) {
    await undoClaim(link);
    if (isAPIError(error)) {
      throw error;
    }
    // A provider error can quote the file name or storage path, so only its class is logged.
    logger.error("Document link file access failed", {errorName: errorNameOf(error)});
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 500,
      title: "Failed to access file",
    });
  }
  try {
    await pipeline(store.createReadStream({key: link.storageKey}), res);
  } catch (error: unknown) {
    logger.error("Document link stream failed", {errorName: errorNameOf(error)});
    if (!res.headersSent) {
      throw new APIError({status: 500, title: "Failed to stream file"});
    }
  }
};

// The adapter contract has no conditional delete, so ownership is decided by the bytes: only an
// object that still holds exactly what this upload wrote is removed. That holds even when the
// replacement landed before this upload's own metadata read, which a write-time check would
// miss. A replacement between the final read and the delete stays a residual race.
const removeIfStillOwned = async ({
  body,
  key,
  store,
}: {
  body: Buffer;
  key: string;
  store: StorageAdapter;
}): Promise<void> => {
  try {
    const current = await store.head({key});
    if (!current || current.size !== body.length) {
      return;
    }
    if (!body.equals(await store.get({key}))) {
      return;
    }
    await store.delete({key});
  } catch (cleanupError: unknown) {
    logger.warn("Could not remove an upload after a failure", {
      errorName: errorNameOf(cleanupError),
    });
  }
};

// Names are reserved on the link document, so two uploads of one name cannot take the same key.
// A name already taken gets " (2)" before the extension.
const reserveName = async ({
  isTaken,
  linkId,
  name,
}: {
  /** True when an object already sits at the name, such as one the owner placed by hand. */
  isTaken: (candidate: string) => Promise<boolean>;
  linkId: DocumentLinkDocument["_id"];
  name: string;
}): Promise<string> => {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let attempt = 2; ; attempt += 1) {
    const reserved = await DocumentLink.updateOne(
      {_id: linkId, receivedNames: {$ne: candidate}},
      {$push: {receivedNames: candidate}}
    );
    // A reservation whose key already holds an object stays reserved, so it is never reused.
    if (reserved.modifiedCount === 1 && !(await isTaken(candidate))) {
      return candidate;
    }
    candidate = `${stem} (${attempt})${extension}`;
  }
};

const safeName = (original: string): string => {
  const cleaned = original.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
  return cleaned.length > 0 ? cleaned : "file";
};

// One atomic update claims a file slot, so parallel uploads cannot pass the limit.
const claimSlot = async (link: DocumentLinkDocument, req: express.Request): Promise<void> => {
  const claimed = await DocumentLink.findOneAndUpdate(
    {
      _id: link._id,
      $expr: {$lt: ["$filesReceived", "$maxFiles"]},
      expiresAt: {$gt: DateTime.now().toJSDate()},
      kind: "request",
      lockedAt: null,
      revokedAt: null,
      sessionDigest: link.sessionDigest,
      sessionExpiresAt: {$gt: DateTime.now().toJSDate()},
    },
    {$inc: {filesReceived: 1}}
  );
  if (!claimed) {
    const current = (await DocumentLink.findById(link._id)) ?? link;
    const currentStatus = statusOf(current);
    // Still active means the session ended after the check, so the caller signs in again.
    if (currentStatus === "active") {
      throw sessionRequired();
    }
    await refuseLink({link: current, req, status: currentStatus});
  }
};

// An outside person's upload is stricter than an owner's: only types with a byte check, and
// never SVG or HTML, which a browser can run as a page.
const assertLinkUploadBytes = (file: Express.Multer.File): void => {
  const refused = (detail: string): APIError =>
    new APIError({detail, disableExternalErrorTracking: true, status: 400, title: MISMATCH_TITLE});
  const type = file.mimetype.split(";")[0].trim().toLowerCase();
  refuseHeif({buffer: file.buffer, mimeType: type});
  if (type === "image/svg+xml" || type === "text/html" || !hasByteCheck(type)) {
    throw refused(`Files of type ${type} cannot be uploaded to a request link`);
  }
  const check = checkUploadBytes({buffer: file.buffer, mimeType: type});
  if (!check.ok) {
    throw refused(check.reason);
  }
};

export const receiveLinkedFile = async ({
  assertUploadsEnabled,
  parseUpload,
  req,
  res,
  store,
}: {
  assertUploadsEnabled: () => Promise<void>;
  parseUpload: (req: express.Request, res: express.Response) => Promise<void>;
  req: express.Request;
  res: express.Response;
  store: StorageAdapter;
}): Promise<void> => {
  const link = await findLinkBySession(sessionFromRequest(req));
  if (link.kind !== "request") {
    throw wrongLinkType();
  }
  const status = statusOf(link);
  if (status !== "active") {
    await refuseLink({link, req, status});
  }
  await assertUploadsEnabled();
  await parseUpload(req, res);
  const file = (req as unknown as {file?: Express.Multer.File}).file;
  if (!file) {
    throw new APIError({status: 400, title: "No file provided"});
  }
  assertLinkUploadBytes(file);
  // Photos can carry GPS and device details, so only the cleaned bytes are stored. This runs
  // before a slot is claimed, so an unreadable image does not use one up.
  file.buffer = storableUploadBytes({buffer: file.buffer, mimeType: file.mimetype});
  await claimSlot(link, req);
  let name: string | undefined;
  let ownedKey: string | undefined;
  try {
    const putCreateOnly = store.putCreateOnly?.bind(store);
    // Without an atomic create-only write a request upload could replace an owner's concurrent
    // write, so such an adapter cannot accept outside uploads.
    if (!putCreateOnly) {
      logger.error("Storage adapter has no create-only write for request uploads", {
        adapterId: store.id,
      });
      throw new APIError({
        disableExternalErrorTracking: true,
        status: 500,
        title: "Failed to store file",
      });
    }
    const baseName = safeName(file.originalname);
    // A create-only write (when the adapter has one) makes a key taken by a concurrent writer
    // collide instead of being replaced, and the upload then moves to the next free name.
    for (;;) {
      name = await reserveName({
        isTaken: async (candidate) =>
          (await store.head({key: `${link.storageKey}${candidate}`})) != null,
        linkId: link._id,
        name: baseName,
      });
      const key = `${link.storageKey}${name}`;
      const args = {body: file.buffer, contentType: file.mimetype, key};
      try {
        await putCreateOnly(args);
        ownedKey = key;
        break;
      } catch (putError: unknown) {
        if ((putError as {code?: string}).code !== "EEXIST") {
          throw putError;
        }
        // The key is taken by someone else; its name stays reserved, so ask for the next one.
      }
    }
    await recordRequiredLinkEvent({
      fileName: name,
      linkId: String(link._id),
      recipientEmail: link.recipientEmail,
      req,
      shareAction: "fileReceived",
    });
    res.status(201).json({data: {name, size: file.buffer.length}});
  } catch (error: unknown) {
    // The name stays reserved, so no other upload can take the key before the cleanup below.
    await DocumentLink.updateOne({_id: link._id}, {$inc: {filesReceived: -1}});
    // Only an object still holding this upload's bytes is removed, never one an owner wrote over
    // it in the meantime (the audit wait above is where that window opens).
    if (ownedKey) {
      await removeIfStillOwned({body: file.buffer, key: ownedKey, store});
    }
    if (isAPIError(error)) {
      throw error;
    }
    logger.error("Document link upload failed", {errorName: errorNameOf(error)});
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 500,
      title: "Failed to store file",
    });
  }
};
