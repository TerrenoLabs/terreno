import {
  APIError,
  asyncHandler,
  createRouteRateLimitMiddleware,
  logger,
  type StorageAdapter,
  z,
} from "@terreno/api";
import type express from "express";
import {DateTime} from "luxon";

import {DocumentLink} from "./documentLinkModel";
import type {DocumentLinkDocument} from "./documentLinkTypes";
import {recordLinkEvent, refuseLink} from "./linkAudit";
import {buildCodeMail, type LinkMail, type LinkTemplates} from "./linkEmails";
import {
  CODE_TTL_MINUTES,
  digestCode,
  digestsMatch,
  newCode,
  newSecret,
  normalizeEmail,
  SESSION_TTL_MINUTES,
  sha256,
} from "./linkSecrets";
import {statusOf} from "./linkView";

export interface AccessRateLimit {
  /** Access calls allowed per IP in each window. Defaults to 30. */
  max?: number;
  /** Window length in milliseconds. Defaults to 15 minutes. */
  windowMs?: number;
}

export interface AccessSettings {
  rateLimit?: AccessRateLimit;
  appName?: string;
  codeSecret: string;
  sendMail: (mail: LinkMail) => Promise<void>;
  store: StorageAdapter;
  templates?: LinkTemplates;
}

const tokenBody = z.object({token: z.string().min(1).max(200)});
const startBody = tokenBody.extend({email: z.string().max(320)});
const verifyBody = startBody.extend({code: z.string().max(20)});

const linkNotFound = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 404, title: "Link not found"});

const findByToken = async (token: string): Promise<DocumentLinkDocument> => {
  const link = await DocumentLink.findOneOrNone({tokenDigest: sha256(token)});
  if (!link) {
    throw linkNotFound();
  }
  return link;
};

const MAX_WRONG_CODES = 5;
const MAX_CODES_PER_HOUR = 5;
const IP_LIMIT = 30;
const IP_WINDOW_MINUTES = 15;

// One budget per IP across status, start and verify, so the three routes share a bucket.
const createIpLimiter = (rateLimit: AccessRateLimit | undefined): express.RequestHandler =>
  createRouteRateLimitMiddleware({
    keyBy: "ip",
    max: rateLimit?.max ?? IP_LIMIT,
    name: "document-link-access",
    windowMs: rateLimit?.windowMs ?? IP_WINDOW_MINUTES * 60_000,
  }) as express.RequestHandler;

const invalidCode = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 400, title: "Invalid code"});

// Atomic, so parallel guesses cannot slip past the cap. The attempt that reaches it locks the link.
const countWrongCode = async ({
  link,
  req,
}: {
  link: DocumentLinkDocument;
  req: express.Request;
}): Promise<void> => {
  const updated = await DocumentLink.findOneAndUpdate(
    {_id: link._id},
    {$inc: {failedCodeAttempts: 1}},
    {returnDocument: "after"}
  );
  if (!updated || updated.failedCodeAttempts < MAX_WRONG_CODES || updated.lockedAt) {
    return;
  }
  const locked = await DocumentLink.findOneAndUpdate(
    {_id: link._id, lockedAt: {$exists: false}},
    {$set: {lockedAt: DateTime.now().toJSDate()}},
    {returnDocument: "after"}
  );
  if (!locked) {
    return;
  }
  await recordLinkEvent({
    linkId: String(link._id),
    recipientEmail: link.recipientEmail,
    req,
    shareAction: "locked",
  });
};

// Recipient routes carry the token, email and code in bodies and the session in a header, never
// in a URL, so none of them reaches a request log.
export const registerAccessRoutes = ({
  router,
  settings,
}: {
  router: express.Router;
  settings: AccessSettings;
}): void => {
  const ipLimit = createIpLimiter(settings.rateLimit);

  router.post(
    "/access/status",
    ipLimit,
    asyncHandler(async (req: express.Request, res: express.Response) => {
      const link = await findByToken(tokenBody.parse(req.body).token);
      const linkStatus = statusOf(link);
      if (linkStatus === "locked") {
        return refuseLink({link, req, status: linkStatus});
      }
      await recordLinkEvent({
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "opened",
      });
      return res.json({data: {kind: link.kind, status: statusOf(link)}});
    })
  );

  router.post(
    "/access/start",
    ipLimit,
    asyncHandler(async (req: express.Request, res: express.Response) => {
      const body = startBody.parse(req.body);
      const link = await findByToken(body.token);
      // The answer is the same for every email, so it cannot reveal who the recipient is.
      const status = statusOf(link);
      if (status !== "active") {
        return refuseLink({link, req, status});
      }
      const matches = normalizeEmail(body.email) === link.recipientEmail;
      const sentSince = DateTime.now().minus({hours: 1}).toJSDate();
      const recentCodes = (link.codesSentAt ?? []).filter((at) => at > sentSince);
      if (matches && recentCodes.length >= MAX_CODES_PER_HOUR) {
        // Answered like a send so the cap does not show who the recipient is.
        await recordLinkEvent({
          detail: {status: "codeLimit"},
          linkId: String(link._id),
          recipientEmail: link.recipientEmail,
          req,
          shareAction: "refused",
        });
      } else if (matches) {
        const sentAt = DateTime.now().toJSDate();
        link.codesSentAt = [...recentCodes, sentAt];
        const code = newCode();
        link.codeDigest = digestCode({code, secret: settings.codeSecret});
        link.codeExpiresAt = DateTime.now().plus({minutes: CODE_TTL_MINUTES}).toJSDate();
        await link.save();
        try {
          await settings.sendMail(
            buildCodeMail({
              appName: settings.appName,
              code,
              expiresAt: link.codeExpiresAt,
              senderName: link.senderName,
              templates: settings.templates,
              to: link.recipientEmail,
            })
          );
        } catch (error) {
          // The reply stays the same 202 as for any address, and the unused slot is given back.
          logger.warn("Document link code email failed", {
            error: error instanceof Error ? error.message : "unknown",
          });
          await DocumentLink.updateOne(
            {_id: link._id},
            {$pull: {codesSentAt: sentAt}, $set: {codeDigest: null, codeExpiresAt: null}}
          );
          await recordLinkEvent({
            failed: true,
            linkId: String(link._id),
            recipientEmail: link.recipientEmail,
            req,
            shareAction: "codeSent",
          });
          return res.status(202).json({data: {sent: true}});
        }
        await recordLinkEvent({
          linkId: String(link._id),
          recipientEmail: link.recipientEmail,
          req,
          shareAction: "codeSent",
        });
      }
      return res.status(202).json({data: {sent: true}});
    })
  );

  router.post(
    "/access/verify",
    ipLimit,
    asyncHandler(async (req: express.Request, res: express.Response) => {
      const body = verifyBody.parse(req.body);
      const link = await findByToken(body.token);
      const status = statusOf(link);
      if (status !== "active") {
        return refuseLink({link, req, status});
      }
      const isCodeLive =
        link.codeDigest != null &&
        link.codeExpiresAt != null &&
        DateTime.fromJSDate(link.codeExpiresAt) > DateTime.now();
      const isMatch =
        isCodeLive &&
        normalizeEmail(body.email) === link.recipientEmail &&
        digestsMatch(
          link.codeDigest ?? "",
          digestCode({code: body.code.trim(), secret: settings.codeSecret})
        );
      if (!isMatch) {
        if (normalizeEmail(body.email) === link.recipientEmail) {
          await countWrongCode({link, req});
        }
        throw invalidCode();
      }
      // A replaced file was never shared with this recipient, so no session is issued for it.
      const head =
        link.kind === "request" ? null : await settings.store.head({key: link.storageKey});
      if (head && link.sharedVersion && head.updated !== link.sharedVersion) {
        return refuseLink({link, req, status: "revoked"});
      }
      const session = newSecret();
      const sessionExpiresAt = DateTime.now().plus({minutes: SESSION_TTL_MINUTES});
      // One conditional write consumes the code, so a parallel verification or a lock that landed
      // since the check above cannot also be issued a session.
      const consumed = await DocumentLink.updateOne(
        {
          _id: link._id,
          codeDigest: link.codeDigest,
          lockedAt: null,
          revokedAt: null,
        },
        {
          $set: {
            codeDigest: null,
            codeExpiresAt: null,
            failedCodeAttempts: 0,
            sessionDigest: sha256(session),
            sessionExpiresAt: sessionExpiresAt.toJSDate(),
          },
        }
      );
      if (consumed.modifiedCount !== 1) {
        const current = (await DocumentLink.findById(link._id)) ?? link;
        const currentStatus = statusOf(current);
        if (currentStatus !== "active") {
          return refuseLink({link: current, req, status: currentStatus});
        }
        throw invalidCode();
      }
      await recordLinkEvent({
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "verified",
      });
      if (link.kind === "request") {
        return res.json({
          data: {
            link: {
              expiresAt: DateTime.fromJSDate(link.expiresAt).toUTC().toISO(),
              filesLeft: Math.max(0, (link.maxFiles ?? 0) - link.filesReceived),
              note: link.note ?? null,
              senderName: link.senderName,
            },
            session,
            sessionExpiresAt: sessionExpiresAt.toUTC().toISO(),
          },
        });
      }
      return res.json({
        data: {
          link: {
            contentType: head?.contentType ?? "application/octet-stream",
            downloadsLeft:
              link.maxDownloads == null ? null : link.maxDownloads - link.downloadCount,
            expiresAt: DateTime.fromJSDate(link.expiresAt).toUTC().toISO(),
            fileName: link.fileName,
            note: link.note ?? null,
            senderName: link.senderName,
            size: head?.size ?? 0,
          },
          session,
          sessionExpiresAt: sessionExpiresAt.toUTC().toISO(),
        },
      });
    })
  );
};
