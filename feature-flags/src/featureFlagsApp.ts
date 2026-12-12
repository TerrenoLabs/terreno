import {OpenFeature} from "@openfeature/server-sdk";
import {
  type AdminContribution,
  APIError,
  createOpenApiBuilder,
  defineRoutes,
  logger,
  type ModelRouterOptions,
  modelRouter,
  mountRouter,
  mountRouteTable,
  type OpenApiMiddleware,
  type PermissionMethod,
  Permissions,
  type RouteTable,
  reply,
  type TerrenoPlugin,
} from "@terreno/api";
import type express from "express";
import type {Model} from "mongoose";
import mongoose from "mongoose";
import {evaluateAllFlags} from "./evaluate";
import {FeatureFlag} from "./featureFlagModel";
import {buildFlagDefinition} from "./flagConfiguration";
import {MongoFeatureFlagProvider} from "./openFeatureProvider";
import type {
  FeatureFlagDocument,
  FeatureFlagsLiveUpdatesOptions,
  FeatureFlagsOptions,
  FlagDefinition,
  SegmentFunction,
} from "./types";

let evaluateDeprecationWarned = false;

const resolveSocketServer = (
  live: FeatureFlagsLiveUpdatesOptions
): import("./types").FeatureFlagsSocketEmitter | null => {
  const server = live.socketIoServer;
  if (typeof server === "function") {
    return server();
  }
  return server;
};

/**
 * TerrenoPlugin that provides feature flags and A/B testing.
 *
 * Creates admin CRUD endpoints for managing flags and a user-facing
 * evaluation endpoint that returns all flag values for the current user.
 *
 * @example
 * ```typescript
 * const segments = {
 *   "pro-users": (user) => user.plan === "pro",
 *   "beta-testers": (user) => user.betaTester === true,
 * };
 *
 * new TerrenoApp({ userModel: User })
 *   .register(new FeatureFlagsApp({ segments }))
 *   .start();
 * ```
 */
export class FeatureFlagsApp implements TerrenoPlugin {
  private options: FeatureFlagsOptions;
  private segments: Record<string, SegmentFunction>;
  private mongoProvider?: MongoFeatureFlagProvider;

  constructor(options?: FeatureFlagsOptions) {
    this.options = options ?? {};
    this.segments = this.options.segments ?? {};
  }

  adminContribution(): AdminContribution {
    return {
      homeWidgets: [{displayName: "Flag Overrides", icon: "flag", id: "feature-flags-overrides"}],
      models: [
        {
          admin: {
            defaultSort: "-created",
            displayName: "Feature Flags",
            // Archived flags are hidden by default; the filter drawer shows them on demand.
            filters: [{defaultValue: false, field: "archived", kind: "boolean"}],
            listFields: ["key", "name", "type", "enabled", "defaultVariant", "created"],
            searchFields: ["key", "name"],
            sortableFields: ["key", "name", "type", "enabled", "created"],
          },
          model: FeatureFlag as Model<FeatureFlagDocument>,
          routePath: "/feature-flags",
        },
      ],
    };
  }

  /** The user-facing flag routes (configuration, deprecated evaluate, segments) as fetch routes. */
  fetchRoutes(): RouteTable {
    const basePath = this.options.basePath ?? "/feature-flags";
    const canViewSegments: PermissionMethod<unknown> = (_method, user) => {
      const allowed = this.options.segmentsPermission
        ? this.options.segmentsPermission(user)
        : Boolean((user as {admin?: boolean} | undefined)?.admin);
      if (!allowed) {
        throw new APIError({status: 403, title: "Only admins can view segments"});
      }
      return true;
    };

    return defineRoutes("", {
      [`GET ${basePath}/evaluate`]: {
        handler: async (ctx) => {
          if (!evaluateDeprecationWarned) {
            evaluateDeprecationWarned = true;
            logger.warn(
              "[feature-flags] GET /evaluate is deprecated; migrate clients to GET /flagConfiguration or use useFeatureFlags / useTerrenoFeatureFlags from @terreno/syncdb/flags."
            );
          }

          const user = ctx.user as {_id?: unknown; id?: string} | undefined;
          if (!user) {
            throw new APIError({status: 401, title: "Authentication required"});
          }

          const userId = String(user._id ?? user.id);
          const results = await evaluateAllFlags(FeatureFlag, userId, user, this.segments);
          const sunset = new Date(Date.now() + 90 * 86400000).toUTCString();
          return reply(200, {data: results}, {Deprecation: "true", Sunset: sunset});
        },
        permissions: [Permissions.IsAuthenticated],
      },
      [`GET ${basePath}/flagConfiguration`]: {
        handler: async (ctx) => {
          const user = ctx.user as {_id?: unknown; id?: string} | undefined;
          if (!user) {
            throw new APIError({status: 401, title: "Authentication required"});
          }

          const targetingKey = String(user._id ?? user.id);
          const flags = await FeatureFlag.find({archived: {$ne: true}});
          const config: Record<string, FlagDefinition> = {};

          for (const flag of flags) {
            // Disabled boolean flags are sent as `off` so clients can tell a turned-off
            // flag from one that was never created. Disabled variant flags stay omitted.
            if (!flag.enabled && flag.type !== "boolean") {
              continue;
            }
            config[flag.key] = buildFlagDefinition(flag, targetingKey, user, this.segments);
          }

          return config;
        },
        permissions: [Permissions.IsAuthenticated],
      },
      [`GET ${basePath}/segments`]: {
        handler: () => Object.keys(this.segments),
        permissions: [Permissions.IsAuthenticated, canViewSegments],
      },
    });
  }

  register(app: express.Application, openApi?: unknown): void {
    const basePath = this.options.basePath ?? "/feature-flags";
    const openFeatureDomain = this.options.openFeatureDomain ?? "feature-flags";

    const routerOptions: ModelRouterOptions<FeatureFlagDocument> = {
      ...(openApi ? {openApi: openApi as OpenApiMiddleware} : {}),
      permissions: this.options.permissions ?? {
        create: [Permissions.IsAdmin],
        delete: [Permissions.IsAdmin],
        list: [Permissions.IsAdmin],
        read: [Permissions.IsAdmin],
        update: [Permissions.IsAdmin],
      },
      sort: "-created",
    };

    this.mongoProvider = new MongoFeatureFlagProvider({
      flagModel: FeatureFlag,
      segments: this.segments,
    });
    OpenFeature.setProvider(openFeatureDomain, this.mongoProvider);

    mountRouter(
      app,
      `${basePath}/flags`,
      modelRouter(FeatureFlag as Model<FeatureFlagDocument>, routerOptions)
    );

    mountRouteTable(app, this.fetchRoutes(), {
      docs: {
        // Documentation only: request validation stays off so the handler behaves as before.
        [`GET ${basePath}/flagConfiguration`]: createOpenApiBuilder(
          openApi ? {openApi: openApi as OpenApiMiddleware} : {}
        )
          .withTags(["feature-flags"])
          .withSummary("Get every flag's configuration resolved for the current user")
          .withDescription(
            "Keyed by flag key. Disabled boolean flags are included with disabled: true; disabled variant flags are omitted."
          )
          .withResponse(
            200,
            {
              data: {
                additionalProperties: {
                  properties: {
                    defaultVariant: {
                      description: "The variant to use for the current user",
                      type: "string",
                    },
                    disabled: {type: "boolean"},
                    variants: {
                      additionalProperties: {oneOf: [{type: "boolean"}, {type: "string"}]},
                      description: "Variant name to its value",
                      type: "object",
                    },
                  },
                  required: ["defaultVariant", "disabled", "variants"],
                  type: "object",
                },
                type: "object",
              },
            },
            {required: ["data"]}
          )
          .withValidation({enabled: false})
          .build(),
      },
    });

    const live = this.options.liveUpdates;
    if (live && this.mongoProvider) {
      const eventName = live.eventName ?? "featureFlagsChanged";
      let stream: {
        close: () => Promise<void> | void;
        on: (event: string, handler: (...args: unknown[]) => void) => unknown;
      } | null = null;
      let didRetry = false;

      const cleanupStream = (): void => {
        try {
          stream?.close();
        } catch {
          /* ignore close errors */
        }
        stream = null;
      };

      const bindStream = (): void => {
        try {
          stream = FeatureFlag.watch([], {fullDocument: "updateLookup"});
        } catch (err) {
          logger.warn(
            `[feature-flags] FeatureFlag.watch() failed — live updates require MongoDB as a replica set (even single-node). ${String(err)}`
          );
          return;
        }

        stream.on("change", (change) => {
          const key = (change as {fullDocument?: {key?: string}}).fullDocument?.key;
          const ioResolved = resolveSocketServer(live);
          if (ioResolved) {
            ioResolved.emit(eventName, {key});
          }
          this.mongoProvider?.emitConfigurationChanged();
        });

        stream.on("error", (err) => {
          logger.warn(`[feature-flags] change stream error: ${String(err)}`);
          cleanupStream();
          if (!didRetry) {
            didRetry = true;
            bindStream();
            return;
          }
          logger.warn("[feature-flags] change stream disabled after repeated errors");
        });
      };

      bindStream();

      const onConnectionClose = (): void => {
        cleanupStream();
      };
      mongoose.connection.on("close", onConnectionClose);
    }
  }
}
