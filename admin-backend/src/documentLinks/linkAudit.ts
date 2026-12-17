import {
  type AuditEventVerb,
  getOrgContext,
  recordAuditEvent,
  recordRequiredAuditEvent,
} from "@terreno/api";
import type express from "express";

type ShareAction = "created" | "opened" | "codeSent" | "verified" | "downloaded";

interface LinkAuditArgs {
  actorId?: string;
  detail?: string;
  linkId: string;
  recipientEmail: string;
  req: express.Request;
  shareAction: ShareAction;
}

const VERB_BY_ACTION: Record<ShareAction, AuditEventVerb> = {
  codeSent: "updated",
  created: "created",
  downloaded: "viewed",
  opened: "viewed",
  verified: "updated",
};

const organizationIdFromContext = (): string | undefined => {
  const organization = getOrgContext()?.organization as {_id?: unknown; id?: unknown} | undefined;
  const id = organization?.id ?? organization?._id;
  return id == null ? undefined : String(id);
};

// `after` is built from an allowlist so a token, code, session or digest can never reach the log.
const buildWrite = ({
  actorId,
  detail,
  linkId,
  recipientEmail,
  req,
  shareAction,
}: LinkAuditArgs): Parameters<typeof recordAuditEvent>[0] => {
  const organizationId = organizationIdFromContext();
  return {
    actorId,
    after: {
      ip: req.ip ?? "unknown",
      recipientEmail,
      shareAction,
      userAgent: req.get("user-agent") ?? "unknown",
      ...(detail ? {detail} : {}),
    },
    modelName: "DocumentLink",
    operation:
      shareAction === "created" ? "create" : shareAction === "downloaded" ? "read" : "update",
    ...(organizationId ? {organizationId} : {}),
    recordId: linkId,
    source: "share",
    verb: VERB_BY_ACTION[shareAction],
  };
};

export const recordLinkEvent = (args: LinkAuditArgs): Promise<void> =>
  recordAuditEvent(buildWrite(args));

export const recordRequiredLinkEvent = (args: LinkAuditArgs): Promise<void> =>
  recordRequiredAuditEvent(buildWrite(args));
