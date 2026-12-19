import {DateTime} from "luxon";

import type {DocumentLinkDocument, DocumentLinkStatus, DocumentLinkView} from "./documentLinkTypes";

export const statusOf = (link: DocumentLinkDocument, now = DateTime.now()): DocumentLinkStatus => {
  if (link.revokedAt) {
    return "revoked";
  }
  const isSpent =
    link.kind === "request"
      ? link.maxFiles != null && link.filesReceived >= link.maxFiles
      : link.maxDownloads != null && link.downloadCount >= link.maxDownloads;
  if (isSpent) {
    return "used";
  }
  if (DateTime.fromJSDate(link.expiresAt) <= now) {
    return "expired";
  }
  if (link.lockedAt) {
    return "locked";
  }
  return "active";
};

const iso = (date: Date | null | undefined): string | null =>
  date ? DateTime.fromJSDate(date).toUTC().toISO() : null;

export const toLinkView = (link: DocumentLinkDocument): DocumentLinkView => ({
  _id: String(link._id),
  created: iso(link.created) ?? "",
  downloadCount: link.downloadCount,
  expiresAt: iso(link.expiresAt) ?? "",
  fileName: link.fileName,
  filesReceived: link.filesReceived,
  kind: link.kind,
  maxDownloads: link.maxDownloads ?? null,
  maxFiles: link.maxFiles ?? null,
  note: link.note ?? null,
  recipientEmail: link.recipientEmail,
  revokedAt: iso(link.revokedAt),
  status: statusOf(link),
});
