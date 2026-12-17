import {APIError, asyncHandler, type StorageAdapter, z} from "@terreno/api";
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

export interface AccessSettings {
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

const invalidCode = (): APIError =>
  new APIError({disableExternalErrorTracking: true, status: 400, title: "Invalid code"});

// Recipient routes carry the token, email and code in bodies and the session in a header, never
// in a URL, so none of them reaches a request log.
export const registerAccessRoutes = ({
  router,
  settings,
}: {
  router: express.Router;
  settings: AccessSettings;
}): void => {
  router.post(
    "/access/status",
    asyncHandler(async (req: express.Request, res: express.Response) => {
      const link = await findByToken(tokenBody.parse(req.body).token);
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
    asyncHandler(async (req: express.Request, res: express.Response) => {
      const body = startBody.parse(req.body);
      const link = await findByToken(body.token);
      // The answer is the same for every email, so it cannot reveal who the recipient is.
      const status = statusOf(link);
      if (status !== "active") {
        return refuseLink({link, req, status});
      }
      const matches = normalizeEmail(body.email) === link.recipientEmail;
      if (matches) {
        const code = newCode();
        link.codeDigest = digestCode({code, secret: settings.codeSecret});
        link.codeExpiresAt = DateTime.now().plus({minutes: CODE_TTL_MINUTES}).toJSDate();
        await link.save();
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
        throw invalidCode();
      }
      const session = newSecret();
      const sessionExpiresAt = DateTime.now().plus({minutes: SESSION_TTL_MINUTES});
      link.sessionDigest = sha256(session);
      link.sessionExpiresAt = sessionExpiresAt.toJSDate();
      link.codeDigest = null;
      link.codeExpiresAt = null;
      await link.save();
      const head = await settings.store.head({key: link.storageKey});
      await recordLinkEvent({
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "verified",
      });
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
