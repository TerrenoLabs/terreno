import {APIError, type StorageAdapter, z} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkView} from "./documentLinkTypes";
import {recordRequiredLinkEvent} from "./linkAudit";
import {newSecret, normalizeEmail, sha256} from "./linkSecrets";
import {toLinkView} from "./linkView";

const DEFAULT_EXPIRY_HOURS = 168;

export interface ShareSettings {
  appBaseUrl: string;
  canShare?: (req: express.Request) => boolean | Promise<boolean>;
}

export const shareBodySchema = z
  .object({
    expiresInHours: z.number().int().min(1).max(720).optional(),
    key: z.string().min(1),
    maxDownloads: z.number().int().min(1).max(100).nullable().optional(),
    note: z.string().max(1000).optional(),
    recipientEmail: z.string().trim().min(3).max(320).email(),
  })
  .strict();

export interface ShareResult {
  link: DocumentLinkView;
  url: string;
}

interface CreateShareArgs {
  body: z.infer<typeof shareBodySchema>;
  ownerFolder: string;
  req: express.Request;
  senderName: string;
  settings: ShareSettings;
  store: StorageAdapter;
  userId: string;
}

const fileNotFound = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 404, title: "File not found"});

// The key is relative to the caller's own folder for every caller, so it cannot name anyone
// else's file.
const resolveOwnKey = ({key, ownerFolder}: {key: string; ownerFolder: string}): string => {
  if (key.startsWith("/") || key.split("/").includes("..") || key.endsWith("/")) {
    throw fileNotFound();
  }
  return `${ownerFolder}${key}`;
};

export const createShareLink = async ({
  body,
  ownerFolder,
  req,
  senderName,
  settings,
  store,
  userId,
}: CreateShareArgs): Promise<ShareResult> => {
  if (settings.canShare && !(await settings.canShare(req))) {
    throw new APIError({status: 403, title: "Sharing is not enabled"});
  }
  const storageKey = resolveOwnKey({key: body.key, ownerFolder});
  const head = await store.head({key: storageKey});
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
    storageKey,
    tokenDigest: sha256(token),
  });
  return {link: toLinkView(link), url: `${settings.appBaseUrl.replace(/\/$/, "")}/share/${token}`};
};
