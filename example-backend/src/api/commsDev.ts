import {APIError, modelRouter, Permissions, z} from "@terreno/api";
import {getCommsService, PushToken, type PushTokenDocument} from "@terreno/comms";
import type {Model} from "mongoose";

import type {DevOutbox} from "../utils/devOutbox";

interface AuthenticatedUser {
  _id: unknown;
}

const getAuthenticatedUser = (user: unknown): AuthenticatedUser => {
  const authenticated = user as AuthenticatedUser | undefined;
  if (!authenticated?._id) {
    throw new APIError({status: 401, title: "Authentication required"});
  }
  return authenticated;
};

const testPushBodySchema = z
  .object({
    body: z.string().optional(),
    title: z.string().optional(),
  })
  .strict();

const disabledCrud = {
  create: [],
  delete: [],
  list: [],
  read: [],
  update: [],
};

const outboxQuerySchema = z.object({to: z.string().optional()});

/**
 * Dev-only routes mounted at `/comms/dev`: `testPush` and, when an outbox is given, an admin
 * read of recent mail (`GET /comms/dev/outbox?to=`). Omitted in production.
 */
export const createCommsDevRouter = ({outbox}: {outbox?: DevOutbox} = {}) =>
  process.env.NODE_ENV === "production"
    ? undefined
    : modelRouter("/comms/dev", PushToken as Model<PushTokenDocument>, {
        collectionActions: {
          ...(outbox
            ? {
                outbox: {
                  handler: async ({query, user}: {query: unknown; user?: unknown}) => {
                    // Checked here, not as a permission: a denied collection action answers 405.
                    if ((user as {admin?: boolean} | undefined)?.admin !== true) {
                      throw new APIError({status: 403, title: "Admins only"});
                    }
                    return outbox.list({to: outboxQuerySchema.parse(query).to});
                  },
                  method: "GET" as const,
                  permissions: [Permissions.IsAuthenticated],
                  query: outboxQuerySchema,
                  summary: "Read recent development mail, newest first",
                  tag: "comms",
                },
              }
            : {}),
          testPush: {
            body: testPushBodySchema,
            handler: async ({body, user}) => {
              const authenticated = getAuthenticatedUser(user);
              const payload = body as z.infer<typeof testPushBodySchema>;
              const results = await getCommsService().sendPushToUser({
                body: payload.body?.trim() ? payload.body : "Terreno test notification",
                title: payload.title?.trim() ? payload.title : "Test push",
                userId: String(authenticated._id),
              });
              return {
                accepted: results.filter((result) => result.accepted).length,
                results,
                tokenCount: results.length,
              };
            },
            method: "POST",
            permissions: [Permissions.IsAuthenticated],
            summary: "Send a development test push to the caller's registered devices",
            tag: "comms",
          },
        },
        permissions: disabledCrud,
      });

export const commsDevRouter = createCommsDevRouter();
