import {
  APIError,
  createOpenApiBuilder,
  defineRoutes,
  getNotificationService,
  type ModelRouterOptions,
  mountRouteTable,
  Permissions,
  z,
} from "@terreno/api";
import type express from "express";

const DEV_NOTIFY_PATH = "/notifications/dev/notify";

const notifyBodySchema = z.object({
  body: z.string().optional(),
  href: z.string().optional(),
  kind: z.string().optional(),
  title: z.string().optional(),
});

export const addDevNotificationRoutes = (
  router: express.Router,
  options?: Partial<ModelRouterOptions<unknown>>
): void => {
  if (process.env.NODE_ENV === "production") {
    return;
  }

  const table = defineRoutes("", {
    [`POST ${DEV_NOTIFY_PATH}`]: {
      body: notifyBodySchema,
      handler: async ({body, user}) => {
        if (!user?.id) {
          throw new APIError({status: 401, title: "Authentication required"});
        }
        const notificationId = await getNotificationService().notify({
          body: body.body?.trim() ? body.body : "Terreno test notification",
          href: body.href?.trim() ? body.href : "/",
          kind: body.kind?.trim() ? body.kind : "demo",
          title: body.title?.trim() ? body.title : "Test notification",
          userId: user.id,
        });
        return {notificationId};
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountRouteTable(router, table, {
    docs: {
      [`POST ${DEV_NOTIFY_PATH}`]: createOpenApiBuilder(options ?? {})
        .withTags(["notifications"])
        .withSummary("Send a development test notification to the current user")
        .withRequestBody({
          body: {type: "string"},
          href: {type: "string"},
          kind: {type: "string"},
          title: {type: "string"},
        })
        .withResponse(200, {
          data: {
            properties: {
              notificationId: {type: "string"},
            },
            type: "object",
          },
        })
        .build(),
    },
  });
};
