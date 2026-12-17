import {pipeline} from "node:stream/promises";
import {APIError, logger, type StorageAdapter} from "@terreno/api";
import type express from "express";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkDocument} from "./documentLinkTypes";
import {recordRequiredLinkEvent} from "./linkAudit";
import {sha256} from "./linkSecrets";
import {statusOf} from "./linkView";

const SESSION_SCHEME = "DocumentLink ";

const sessionFromRequest = (req: express.Request): string | undefined => {
  const header = req.get("authorization");
  if (!header?.startsWith(SESSION_SCHEME)) {
    return undefined;
  }
  const session = header.slice(SESSION_SCHEME.length).trim();
  return session.length > 0 ? session : undefined;
};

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
    sessionExpiresAt: {$gt: new Date()},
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

const refusalFor = (link: DocumentLinkDocument): APIError => {
  const status = statusOf(link);
  const title =
    status === "revoked"
      ? "Link revoked"
      : status === "used"
        ? "Link already used"
        : "Link expired";
  return new APIError({disableExternalErrorTracking: true, status: 410, title});
};

// One atomic update claims a use, so two downloads racing for the last use cannot both win.
const claimUse = async (link: DocumentLinkDocument): Promise<void> => {
  const claimed = await DocumentLink.findOneAndUpdate(
    {
      _id: link._id,
      $or: [{maxDownloads: null}, {$expr: {$lt: ["$downloadCount", "$maxDownloads"]}}],
      expiresAt: {$gt: new Date()},
      revokedAt: null,
    },
    {$inc: {downloadCount: 1}}
  );
  if (!claimed) {
    throw refusalFor((await DocumentLink.findById(link._id)) ?? link);
  }
};

const undoClaim = async (link: DocumentLinkDocument): Promise<void> => {
  await DocumentLink.updateOne({_id: link._id}, {$inc: {downloadCount: -1}});
};

const contentDisposition = (fileName: string): string => {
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
  await claimUse(link);
  try {
    const head = await store.head({key: link.storageKey});
    if (!head) {
      throw new APIError({
        disableExternalErrorTracking: true,
        status: 404,
        title: "File not found",
      });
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
    throw error;
  }
  try {
    await pipeline(store.createReadStream({key: link.storageKey}), res);
  } catch (error: unknown) {
    logger.error("Document link stream failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    if (!res.headersSent) {
      throw new APIError({status: 500, title: "Failed to stream file"});
    }
  }
};
