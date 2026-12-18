import type express from "express";
import {DateTime} from "luxon";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkDocument} from "./documentLinkTypes";
import {recordLinkEvent} from "./linkAudit";

export type RevokeReason = "fileDeleted" | "fileReplaced" | "owner";

// One conditional update flips `revokedAt`, so only the request that wins writes the audit row.
const revokeOne = async ({
  actorId,
  link,
  reason,
  req,
}: {
  actorId?: string;
  link: DocumentLinkDocument;
  reason: RevokeReason;
  req: express.Request;
}): Promise<DocumentLinkDocument> => {
  const won = await DocumentLink.findOneAndUpdate(
    {_id: link._id, revokedAt: null},
    {$set: {revokedAt: DateTime.now().toJSDate()}},
    {returnDocument: "after"}
  );
  if (!won) {
    return (await DocumentLink.findById(link._id)) ?? link;
  }
  await recordLinkEvent({
    actorId,
    linkId: String(won._id),
    reason,
    recipientEmail: won.recipientEmail,
    req,
    shareAction: "revoked",
  });
  return won;
};

export const revokeLink = ({
  link,
  req,
  userId,
}: {
  link: DocumentLinkDocument;
  req: express.Request;
  userId: string;
}): Promise<DocumentLinkDocument> => revokeOne({actorId: userId, link, reason: "owner", req});

/** Revokes every live link to the given storage keys, or to every key under a folder prefix. */
export const revokeLinksForStorage = async ({
  folderPrefix,
  key,
  reason = "fileDeleted",
  req,
  userId,
}: {
  folderPrefix?: string;
  key?: string;
  reason?: RevokeReason;
  req: express.Request;
  userId?: string;
}): Promise<void> => {
  const escaped = folderPrefix?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filter = folderPrefix
    ? {revokedAt: null, storageKey: {$regex: `^${escaped}`}}
    : {revokedAt: null, storageKey: key};
  const links = await DocumentLink.find(filter);
  for (const link of links) {
    await revokeOne({actorId: userId, link, reason, req});
  }
};
