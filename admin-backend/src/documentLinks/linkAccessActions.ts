import {
  APIError,
  asyncHandler,
  type CollectionActionConfig,
  createOpenApiBuilder,
  createRouteRateLimitMiddleware,
  logger,
  type ModelRouterOptions,
  Permissions,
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
import {errorNameOf} from "./logSafe";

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
  /** Largest file in bytes a request link accepts, reported to the verified recipient. */
  maxUploadFileSize?: number;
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

// A provider error can quote the file name or storage path, so only its class is logged.
const headForVerify = async (
  settings: AccessSettings,
  link: DocumentLinkDocument
): ReturnType<StorageAdapter["head"]> => {
  try {
    return await settings.store.head({key: link.storageKey});
  } catch (error) {
    logger.error("Document link file check failed", {errorName: errorNameOf(error)});
    throw new APIError({
      disableExternalErrorTracking: true,
      status: 500,
      title: "Failed to access file",
    });
  }
};
const MAX_CODES_PER_HOUR = 5;
const IP_LIMIT = 30;
const IP_WINDOW_MINUTES = 15;

/** Recipient replies carry sessions and link state, so no browser or proxy may keep them. */
export const noStore: express.RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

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

// One pipeline update counts the wrong code and, when it reaches the cap, sets the lock in the
// same write, so no correct code can slip in between the fifth failure and the lock. Answers
// whether this guess was one of the allowed ones, so racing guesses past the cap are refused.
const countWrongCode = async ({
  link,
  req,
}: {
  link: DocumentLinkDocument;
  req: express.Request;
}): Promise<{isWithinCap: boolean}> => {
  const nextCount = {$add: [{$ifNull: ["$failedCodeAttempts", 0]}, 1]};
  const before = await DocumentLink.findOneAndUpdate(
    {_id: link._id},
    [
      {
        $set: {
          failedCodeAttempts: nextCount,
          lockedAt: {
            $cond: [
              {
                $and: [
                  {$gte: [nextCount, MAX_WRONG_CODES]},
                  {$eq: [{$ifNull: ["$lockedAt", null]}, null]},
                ],
              },
              DateTime.now().toJSDate(),
              "$lockedAt",
            ],
          },
        },
      },
    ],
    {returnDocument: "before", updatePipeline: true}
  );
  const isWithinCap = !before?.lockedAt && (before?.failedCodeAttempts ?? 0) < MAX_WRONG_CODES;
  const reachedCap = before && isWithinCap && before.failedCodeAttempts + 1 >= MAX_WRONG_CODES;
  if (!reachedCap) {
    return {isWithinCap};
  }
  await recordLinkEvent({
    linkId: String(link._id),
    recipientEmail: link.recipientEmail,
    req,
    shareAction: "locked",
  });
  return {isWithinCap};
};

// One conditional pipeline update claims a resend slot and stores the new code together, so
// parallel starts cannot both take the last slot of the hour.
const claimCodeSlot = async ({
  code,
  link,
  settings,
}: {
  code: string;
  link: DocumentLinkDocument;
  settings: AccessSettings;
}): Promise<{
  code: string;
  codeDigest: string;
  codeExpiresAt: Date;
  sentAt: Date;
} | null> => {
  const sentAt = DateTime.now().toJSDate();
  const sentSince = DateTime.now().minus({hours: 1}).toJSDate();
  const codeDigest = digestCode({code, secret: settings.codeSecret});
  const codeExpiresAt = DateTime.now().plus({minutes: CODE_TTL_MINUTES}).toJSDate();
  const recent = {
    $filter: {
      cond: {$gt: ["$$this", sentSince]},
      input: {$ifNull: ["$codesSentAt", []]},
    },
  };
  const claimed = await DocumentLink.findOneAndUpdate(
    {
      _id: link._id,
      $expr: {$lt: [{$size: recent}, MAX_CODES_PER_HOUR]},
      lockedAt: null,
      revokedAt: null,
    },
    [
      {
        $set: {
          codeDigest,
          codeExpiresAt,
          codesSentAt: {$concatArrays: [recent, [sentAt]]},
        },
      },
    ],
    {updatePipeline: true}
  );
  return claimed ? {code, codeDigest, codeExpiresAt, sentAt} : null;
};

interface AccessCtx<TBody> {
  body: TBody;
  req: express.Request;
}

type AccessAction<TBody> = CollectionActionConfig<TBody, unknown, unknown>;

const anonymous = {
  allowAnonymous: true,
  method: "POST" as const,
  permissions: [Permissions.IsAny],
};

const statusAction = (): AccessAction<z.infer<typeof tokenBody>> => ({
  ...anonymous,
  body: tokenBody,
  handler: async ({body, req}: AccessCtx<z.infer<typeof tokenBody>>) => {
    const link = await findByToken(body.token);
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
    return {kind: link.kind, status: statusOf(link)};
  },
  summary: "Check what a recipient link is and whether it still works",
});

const startAction = (settings: AccessSettings): AccessAction<z.infer<typeof startBody>> => ({
  ...anonymous,
  body: startBody,
  handler: async ({body, req}: AccessCtx<z.infer<typeof startBody>>) => {
    const link = await findByToken(body.token);
    // The answer is the same for every email, so it cannot reveal who the recipient is.
    const status = statusOf(link);
    if (status !== "active") {
      return refuseLink({link, req, status});
    }
    const matches = normalizeEmail(body.email) === link.recipientEmail;
    const claimed = matches ? await claimCodeSlot({code: newCode(), link, settings}) : null;
    if (matches && !claimed) {
      // Answered like a send so the cap does not show who the recipient is.
      await recordLinkEvent({
        detail: {status: "codeLimit"},
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "refused",
      });
    } else if (claimed) {
      const {code, codeDigest, codeExpiresAt, sentAt} = claimed;
      try {
        await settings.sendMail(
          buildCodeMail({
            appName: settings.appName,
            code,
            expiresAt: codeExpiresAt,
            senderName: link.senderName,
            templates: settings.templates,
            to: link.recipientEmail,
          })
        );
      } catch (error) {
        // The reply stays the same 202 as for any address, and the unused slot is given back.
        logger.warn("Document link code email failed", {errorName: errorNameOf(error)});
        // Scoped to this attempt's digest, so a newer code that landed meanwhile survives.
        await DocumentLink.updateOne(
          {_id: link._id, codeDigest},
          {$set: {codeDigest: null, codeExpiresAt: null}}
        );
        await DocumentLink.updateOne({_id: link._id}, {$pull: {codesSentAt: sentAt}});
        await recordLinkEvent({
          failed: true,
          linkId: String(link._id),
          recipientEmail: link.recipientEmail,
          req,
          shareAction: "codeSent",
        });
        return {sent: true};
      }
      await recordLinkEvent({
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "codeSent",
      });
    }
    return {sent: true};
  },
  status: 202,
  summary: "Email a one-time code to the recipient",
});

const verifyAction = (settings: AccessSettings): AccessAction<z.infer<typeof verifyBody>> => ({
  ...anonymous,
  body: verifyBody,
  handler: async ({body, req}: AccessCtx<z.infer<typeof verifyBody>>) => {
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
        const {isWithinCap} = await countWrongCode({link, req});
        // A guess that raced past the cap is answered as the lock it hit, not as a wrong code.
        if (!isWithinCap) {
          return refuseLink({link, req, status: "locked"});
        }
      }
      // Allowlisted fields only: never the submitted code or an address nobody verified.
      await recordLinkEvent({
        linkId: String(link._id),
        recipientEmail: link.recipientEmail,
        req,
        shareAction: "codeRejected",
      });
      throw invalidCode();
    }
    // A replaced file was never shared with this recipient, so no session is issued for it.
    const head = link.kind === "request" ? null : await headForVerify(settings, link);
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
        codeExpiresAt: {$gt: DateTime.now().toJSDate()},
        expiresAt: {$gt: DateTime.now().toJSDate()},
        failedCodeAttempts: {$lt: MAX_WRONG_CODES},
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
      return {
        link: {
          expiresAt: DateTime.fromJSDate(link.expiresAt).toUTC().toISO(),
          filesLeft: Math.max(0, (link.maxFiles ?? 0) - link.filesReceived),
          maxFileSize: settings.maxUploadFileSize ?? null,
          note: link.note ?? null,
          senderName: link.senderName,
        },
        session,
        sessionExpiresAt: sessionExpiresAt.toUTC().toISO(),
      };
    }
    return {
      link: {
        contentType: head?.contentType ?? "application/octet-stream",
        downloadsLeft: link.maxDownloads == null ? null : link.maxDownloads - link.downloadCount,
        expiresAt: DateTime.fromJSDate(link.expiresAt).toUTC().toISO(),
        fileName: link.fileName,
        note: link.note ?? null,
        senderName: link.senderName,
        size: head?.size ?? 0,
      },
      session,
      sessionExpiresAt: sessionExpiresAt.toUTC().toISO(),
    };
  },
  summary: "Exchange the emailed code for a short-lived session",
});

const ACCESS_BODY_SCHEMAS = {
  start: {
    email: {description: "The recipient's address", type: "string"},
    token: {description: "The token from the link", type: "string"},
  },
  status: {token: {description: "The token from the link", type: "string"}},
  verify: {
    code: {description: "The six-digit code that was emailed", type: "string"},
    email: {description: "The recipient's address", type: "string"},
    token: {description: "The token from the link", type: "string"},
  },
} as const;

// Plain routes (an action name cannot hold a slash) with OpenAPI entries, so the recipient JSON
// contract reaches the spec and the generated client. The per-IP limiter runs ahead of all three.
export const registerAccessRoutes = ({
  options,
  router,
  settings,
}: {
  options?: Partial<ModelRouterOptions<DocumentLinkDocument>>;
  router: express.Router;
  settings: AccessSettings;
}): void => {
  const ipLimit = createIpLimiter(settings.rateLimit);
  const actions = {
    start: startAction(settings),
    status: statusAction(),
    verify: verifyAction(settings),
  };
  for (const name of ["status", "start", "verify"] as const) {
    const action = actions[name] as unknown as AccessAction<unknown>;
    const schema = ACCESS_BODY_SCHEMAS[name] as Record<string, {description: string; type: string}>;
    const docs = options
      ? [
          createOpenApiBuilder(options as Partial<ModelRouterOptions<unknown>>)
            .withTags(["document-links"])
            .withSummary(action.summary ?? name)
            .withOperationId(`documentLinkAccess${name[0].toUpperCase()}${name.slice(1)}`)
            .withRequestBody(
              Object.fromEntries(
                Object.entries(schema).map(([key, value]) => [key, {...value, required: true}])
              )
            )
            .withResponse(action.status ?? 200, {data: {type: "object"}})
            .build(),
        ]
      : [];
    router.post(
      `/access/${name}`,
      noStore,
      ipLimit,
      ...docs,
      asyncHandler(async (req: express.Request, res: express.Response) => {
        const parsed = (action.body as z.ZodType).safeParse(req.body);
        if (!parsed.success) {
          throw new APIError({
            disableExternalErrorTracking: true,
            status: 400,
            title: "Validation failed",
          });
        }
        const body = parsed.data;
        const result = await action.handler({body, req} as never);
        return res.status(action.status ?? 200).json({data: result});
      })
    );
  }
};
