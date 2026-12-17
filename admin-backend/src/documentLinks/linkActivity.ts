import {APIError, createAuditEventModel, isAuditRecorderInstalled} from "@terreno/api";
import mongoose from "mongoose";

const ACTIVITY_LIMIT = 200;

export interface LinkActivityRow {
  created: Date;
  detail?: unknown;
  ip?: string;
  recipientEmail?: string;
  shareAction?: string;
  userAgent?: string;
}

// Rows are projected from an allowlist so nothing else stored on the audit event reaches the owner.
export const listLinkActivity = async (linkId: string): Promise<LinkActivityRow[]> => {
  if (!isAuditRecorderInstalled()) {
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 503,
      title: "Audit log unavailable",
    });
  }
  const AuditEvent = createAuditEventModel(mongoose.connection);
  const events = await AuditEvent.find({
    modelName: "DocumentLink",
    recordId: linkId,
    source: "share",
  })
    .sort([
      ["created", -1],
      ["_id", -1],
    ])
    .limit(ACTIVITY_LIMIT)
    .lean();
  return events.map((event) => {
    const after = (event.after ?? {}) as Record<string, unknown>;
    return {
      created: event.created,
      ...(after.detail !== undefined ? {detail: after.detail} : {}),
      ...(typeof after.ip === "string" ? {ip: after.ip} : {}),
      ...(typeof after.recipientEmail === "string" ? {recipientEmail: after.recipientEmail} : {}),
      ...(typeof after.shareAction === "string" ? {shareAction: after.shareAction} : {}),
      ...(typeof after.userAgent === "string" ? {userAgent: after.userAgent} : {}),
    };
  });
};
