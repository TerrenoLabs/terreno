import {
  defineRoutes,
  type ModelRouterOptions,
  modelRouter,
  type PermissionMethod,
  Permissions,
  type User,
  z,
} from "@terreno/api";
import type express from "express";
import {
  mountModelRegistration,
  mountObservabilityRoutes,
} from "../../observability/routes/observabilityRouteAccess";
import type {HarnessConversationDocument, HarnessSubmitResult} from "../../types/harness";
import {HARNESS_WHEN_BUSY} from "../../types/harness";
import type {Harness} from "../harness";
import {registerHarnessConversation} from "../models/harnessConversation";
import {actionAccessDenied, isOwnerOrAdmin, loadOr404} from "./events";
import {instanceActionDocs} from "./routeDocs";

const submitBody = z
  .object({
    content: z.string().trim().min(1),
    requestId: z.string().trim().min(1),
    whenBusy: z
      .enum([HARNESS_WHEN_BUSY.queue, HARNESS_WHEN_BUSY.steer])
      .default(HARNESS_WHEN_BUSY.queue),
  })
  .strict()
  .describe(
    "A user message. requestId makes the submit idempotent; whenBusy (default queue) says what happens while a turn runs"
  );

// Without a document (the pre-check) defer to the document check, like IsOwner.
const ownerOrAdmin: PermissionMethod<HarnessConversationDocument> = (
  _method,
  user,
  conversation
) => (conversation ? isOwnerOrAdmin(user, conversation) : true);

const ownerOnly: PermissionMethod<HarnessConversationDocument> = (_method, user, conversation) => {
  if (!conversation) {
    return true;
  }
  return Boolean(
    user && conversation.userId && String(conversation.userId) === String(user.id ?? user._id)
  );
};

/**
 * Mount `{basePath}/conversations`: read (owner or admin), list your own, and the
 * `submit` instance action (owner only: messages are sent as the conversation's user).
 */
export const addHarnessConversationRoutes = (
  router: express.IRouter,
  {basePath, harness, openApi}: {basePath: string; harness: Harness; openApi?: unknown}
): void => {
  const model = registerHarnessConversation();

  // Before the CRUD router, whose read path would otherwise see `/:id/submit` first.
  const table = defineRoutes(`${basePath}/conversations`, {
    "POST /:id/submit": {
      body: submitBody,
      handler: async ({body, params, user}): Promise<HarnessSubmitResult> => {
        const doc = await loadOr404(
          (id) => model.findOneOrNone({_id: id}),
          params.id,
          "Conversation"
        );
        if (!ownerOnly("create", user, doc)) {
          throw actionAccessDenied({
            detail: "Only the conversation's owner may send messages",
            method: "create",
            model: "HarnessConversation",
          });
        }
        // Validated by the route's zod body schema.
        const {content, requestId, whenBusy} = body;
        // HarnessConversationOwnedError is already a 409 APIError.
        const conversation = await harness.conversation(doc._id);
        return conversation.send({content, requestId, whenBusy});
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountObservabilityRoutes(
    router,
    table,
    [],
    instanceActionDocs({
      actions: [
        {
          body: submitBody,
          description:
            "Send a user message. Idle: starts a turn. Busy: queue runs it as a later turn; steer adds it to the active turn's next model request. Idempotent on requestId.",
          name: "submit",
          summary: "Submit a message to a harness conversation",
        },
      ],
      basePath: `${basePath}/conversations`,
      openApi,
      tag: "harnessconversations",
    })
  );

  mountModelRegistration(
    router,
    modelRouter(`${basePath}/conversations`, model, {
      ...(openApi
        ? {openApi: openApi as ModelRouterOptions<HarnessConversationDocument>["openApi"]}
        : {}),
      permissions: {
        create: [],
        delete: [],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsAuthenticated, ownerOrAdmin],
        update: [],
      },
      // Lists are always the caller's own conversations, admins included.
      queryFilter: (user?: User) => (user ? {userId: user.id ?? user._id} : null),
      sort: "-created",
    })
  );
};
