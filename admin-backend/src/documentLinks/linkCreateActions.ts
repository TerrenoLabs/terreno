import {APIError, logger, type StorageAdapter, z} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkView} from "./documentLinkTypes";
import {recordLinkEvent, recordRequiredLinkEvent} from "./linkAudit";
import {buildLinkMail, type LinkMail, type LinkTemplates} from "./linkEmails";
import {newSecret, normalizeEmail, sha256} from "./linkSecrets";
import {toLinkView} from "./linkView";
import {errorNameOf, headOrFail} from "./logSafe";

const DEFAULT_EXPIRY_HOURS = 168;

export interface ShareSettings {
  appBaseUrl: string;
  appName?: string;
  canShare?: (req: express.Request) => boolean | Promise<boolean>;
  sendMail: (mail: LinkMail) => Promise<void>;
  templates?: LinkTemplates;
}

export const shareBodySchema = z
  .object({
    expiresInHours: z.number().int().min(1).max(720).optional(),
    key: z.string().min(1),
    maxDownloads: z.number().int().min(1).max(100).nullable().optional(),
    note: z.string().max(1000).optional(),
    recipientEmail: z.string().trim().min(3).max(320).email(),
    sendEmail: z.boolean().optional(),
  })
  .strict();

export const requestBodySchema = z
  .object({
    expiresInHours: z.number().int().min(1).max(720).optional(),
    maxFiles: z.number().int().min(1).max(20).optional(),
    note: z.string().max(1000).optional(),
    recipientEmail: z.string().trim().min(3).max(320).email(),
    sendEmail: z.boolean().optional(),
  })
  .strict();

const DEFAULT_MAX_FILES = 10;

/**
 * The sender's name goes into mail subjects and templates, so control characters (CR and LF
 * above all, which could start a new mail header) become single spaces.
 */
export const senderNameFor = (name: unknown): string =>
  typeof name === "string"
    ? name
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it strips
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/ {2,}/g, " ")
        .trim()
    : "";

export interface ShareResult {
  link: DocumentLinkView & {emailError?: string};
  url: string;
}

interface CreateShareArgs {
  body: z.infer<typeof shareBodySchema>;
  ownerFolder: string;
  /**
   * How the caller's Documents view names their own folder when it browses a wider root
   * (admins see `users/<id>/` under the whole prefix). A key under it is read as own-folder.
   */
  ownerFolderAlias?: string;
  req: express.Request;
  senderName: string;
  settings: ShareSettings;
  /** Resolved after the canShare check, so an unconfigured store cannot mask a 403. */
  getStore: () => StorageAdapter;
  userId: string;
}

// C0 controls and DEL, which storage adapters refuse in a key.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

const fileNotFound = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 404, title: "File not found"});

// The key is relative to the caller's own folder for every caller, so it cannot name anyone
// else's file. An admin's browser names that folder by its alias, which is stripped first.
const resolveOwnKey = ({
  key,
  ownerFolder,
  ownerFolderAlias,
}: {
  key: string;
  ownerFolder: string;
  ownerFolderAlias?: string;
}): string => {
  // Storage adapters refuse these keys outright, which would surface as a 500 instead of a 404.
  const segments = key.split("/");
  const isUnsafe =
    key.startsWith("/") ||
    key.endsWith("/") ||
    key.includes("\\") ||
    CONTROL_CHARACTERS.test(key) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..");
  if (isUnsafe) {
    throw fileNotFound();
  }
  const relative =
    ownerFolderAlias && key.startsWith(ownerFolderAlias) ? key.slice(ownerFolderAlias.length) : key;
  if (relative.length === 0) {
    throw fileNotFound();
  }
  return `${ownerFolder}${relative}`;
};

export const createShareLink = async ({
  body,
  ownerFolder,
  ownerFolderAlias,
  req,
  senderName,
  settings,
  getStore,
  userId,
}: CreateShareArgs): Promise<ShareResult> => {
  if (settings.canShare && !(await settings.canShare(req))) {
    throw new APIError({status: 403, title: "Sharing is not enabled"});
  }
  const storageKey = resolveOwnKey({key: body.key, ownerFolder, ownerFolderAlias});
  const head = await headOrFail({key: storageKey, store: getStore()});
  if (!head) {
    throw fileNotFound();
  }
  const token = newSecret();
  const recipientEmail = normalizeEmail(body.recipientEmail);
  const _id = new mongoose.Types.ObjectId();
  // The audit row is written first: a link that could not be recorded must not exist.
  await recordRequiredLinkEvent({
    actorId: userId,
    linkId: String(_id),
    recipientEmail,
    req,
    shareAction: "created",
  });
  const link = await DocumentLink.create({
    _id,
    expiresAt: DateTime.now()
      .plus({hours: body.expiresInHours ?? DEFAULT_EXPIRY_HOURS})
      .toJSDate(),
    fileName: storageKey.split("/").pop() ?? storageKey,
    kind: "share",
    maxDownloads: body.maxDownloads ?? null,
    note: body.note,
    ownerId: new mongoose.Types.ObjectId(userId),
    recipientEmail,
    senderName,
    sharedVersion: head.updated,
    storageKey,
    tokenDigest: sha256(token),
  });
  const url = `${settings.appBaseUrl.replace(/\/$/, "")}/share/${token}`;
  const view: ShareResult["link"] = toLinkView(link);
  if (body.sendEmail) {
    const failed = await sendLinkEmail({link, req, senderName, settings, url});
    if (failed) {
      view.emailError = "Email could not be sent";
    }
  }
  return {link: view, url};
};

// Uploads land under the owner's own folder, in a folder per request. The key holds no email,
// because keys appear in logged URL paths.
export const createRequestLink = async ({
  body,
  getStore,
  ownerFolder,
  req,
  senderName,
  settings,
  userId,
}: Omit<CreateShareArgs, "body"> & {
  body: z.infer<typeof requestBodySchema>;
}): Promise<ShareResult> => {
  if (settings.canShare && !(await settings.canShare(req))) {
    throw new APIError({status: 403, title: "Sharing is not enabled"});
  }
  // A link whose uploads could only fail must not be issued.
  if (typeof getStore().putCreateOnly !== "function") {
    throw new APIError({
      detail: "The storage adapter has no create-only write, so it cannot accept uploaded files.",
      disableExternalErrorTracking: true,
      status: 400,
      title: "Storage cannot receive uploads",
    });
  }
  const token = newSecret();
  const recipientEmail = normalizeEmail(body.recipientEmail);
  const _id = new mongoose.Types.ObjectId();
  const folderName = `${DateTime.now().toUTC().toISODate()}-${String(_id).slice(-6)}`;
  await recordRequiredLinkEvent({
    actorId: userId,
    linkId: String(_id),
    recipientEmail,
    req,
    shareAction: "created",
  });
  const link = await DocumentLink.create({
    _id,
    expiresAt: DateTime.now()
      .plus({hours: body.expiresInHours ?? DEFAULT_EXPIRY_HOURS})
      .toJSDate(),
    fileName: "requests",
    kind: "request",
    maxFiles: body.maxFiles ?? DEFAULT_MAX_FILES,
    note: body.note,
    ownerId: new mongoose.Types.ObjectId(userId),
    recipientEmail,
    senderName,
    storageKey: `${ownerFolder}requests/${folderName}/`,
    tokenDigest: sha256(token),
  });
  const url = `${settings.appBaseUrl.replace(/\/$/, "")}/upload/${token}`;
  const view: ShareResult["link"] = toLinkView(link);
  if (body.sendEmail) {
    const failed = await sendLinkEmail({link, req, senderName, settings, url});
    if (failed) {
      view.emailError = "Email could not be sent";
    }
  }
  return {link: view, url};
};

// A mail that fails must not undo the link: the owner still has the url to pass on by hand.
const sendLinkEmail = async ({
  link,
  req,
  senderName,
  settings,
  url,
}: {
  link: {_id: unknown; expiresAt: Date; kind: "share" | "request"; recipientEmail: string};
  req: express.Request;
  senderName: string;
  settings: ShareSettings;
  url: string;
}): Promise<boolean> => {
  let failed = false;
  try {
    await settings.sendMail(
      buildLinkMail({
        appName: settings.appName,
        expiresAt: link.expiresAt,
        kind: link.kind,
        senderName,
        templates: settings.templates,
        to: link.recipientEmail,
        url,
      })
    );
  } catch (error) {
    failed = true;
    // Provider errors can quote the recipient or the link, so only a fixed message is logged.
    logger.warn("Document link email failed", {errorName: errorNameOf(error)});
  }
  await recordLinkEvent({
    failed,
    linkId: String(link._id),
    recipientEmail: link.recipientEmail,
    req,
    shareAction: "emailed",
  });
  return failed;
};
