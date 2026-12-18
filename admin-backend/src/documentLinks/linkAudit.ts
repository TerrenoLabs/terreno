import {
  APIError,
  type AuditEventVerb,
  getOrgContext,
  recordAuditEvent,
  recordRequiredAuditEvent,
} from "@terreno/api";
import type express from "express";

type ShareAction =
  | "created"
  | "opened"
  | "codeSent"
  | "codeRejected"
  | "verified"
  | "downloaded"
  | "fileReceived"
  | "refused"
  | "emailed"
  | "revoked"
  | "locked";

interface LinkAuditArgs {
  actorId?: string;
  detail?: {status: string};
  failed?: boolean;
  fileName?: string;
  linkId: string;
  reason?: string;
  recipientEmail: string;
  req: express.Request;
  shareAction: ShareAction;
}

const VERB_BY_ACTION: Record<ShareAction, AuditEventVerb> = {
  codeRejected: "updated",
  codeSent: "updated",
  created: "created",
  downloaded: "viewed",
  emailed: "updated",
  fileReceived: "created",
  locked: "updated",
  opened: "viewed",
  refused: "viewed",
  revoked: "updated",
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
  failed,
  fileName,
  linkId,
  reason,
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
      ...(failed ? {failed: true} : {}),
      ...(fileName ? {fileName} : {}),
      ...(reason ? {reason} : {}),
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

const REFUSAL_TITLES: Record<string, string> = {
  expired: "Link expired",
  locked: "Link locked",
  revoked: "Link revoked",
  used: "Link already used",
};

// A refused request is recorded once, then answered 410 with the reason in `meta.status`.
export const refuseLink = async ({
  link,
  req,
  status,
}: {
  link: {_id: unknown; recipientEmail: string};
  req: express.Request;
  status: string;
}): Promise<never> => {
  await recordAuditEvent(
    buildWrite({
      detail: {status},
      linkId: String(link._id),
      recipientEmail: link.recipientEmail,
      req,
      shareAction: "refused",
    })
  );
  throw new APIError({
    detail: status,
    disableExternalErrorTracking: true,
    meta: {status},
    status: 410,
    title: REFUSAL_TITLES[status] ?? "Link expired",
  });
};
