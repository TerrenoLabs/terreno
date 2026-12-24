import type http from "node:http";
import * as Sentry from "@sentry/bun";
import {
  AdminApp,
  DocumentStorageApp,
  mcpAdminModels,
  mcpAdminScripts,
} from "@terreno/admin-backend";
import {AdminSpaServeApp} from "@terreno/admin-spa";
import {AIAdminApp, AIService, createLocalObservabilityPlugin, ObservabilityApp} from "@terreno/ai";
import {HarnessApp} from "@terreno/ai/harness";
import {AnnouncementsApp} from "@terreno/announcements";
import {
  AccountSecurityApp,
  AuditApp,
  BetterAuthApp,
  backfillAdmins,
  ConsentApp,
  checkModelsStrict,
  configureOpenApiValidator,
  logger,
  Membership,
  type ModelRouterOptions,
  type ModelRouterRegistration,
  NotificationsApp,
  notificationsBeforeSend,
  RealtimeApp,
  rbacRouter,
  registerOrganizationSettings,
  SyncApp,
  syncConsents,
  TerrenoApp,
  VersionCheckPlugin,
  z,
} from "@terreno/api";
import {HealthApp} from "@terreno/api-health";
import {
  CommsApp,
  ConsoleMailProvider,
  ConsoleSmsProvider,
  ConsoleVerificationProvider,
  getCommsService,
} from "@terreno/comms";
import {type ExpoPushClient, ExpoPushProvider} from "@terreno/comms/adapters/expoPush";
import {SendGridMailProvider} from "@terreno/comms/adapters/sendgrid";
import {type TwilioSmsClient, TwilioSmsProvider} from "@terreno/comms/adapters/twilioSms";
import {type TwilioVerifyClient, TwilioVerifyProvider} from "@terreno/comms/adapters/twilioVerify";
import {FeatureFlagsApp} from "@terreno/feature-flags";
import {discoverGatewayGrants} from "@terreno/mcp-gateway";
import {createManagedGateway} from "@terreno/mcp-gateway/admin";
import {Expo} from "expo-server-sdk";
import express from "express";
import mongoose from "mongoose";
import twilio from "twilio";
import {access} from "./access";
import {adminScripts} from "./adminScripts";
import {
  addAiRoutes,
  aiModelsRouter,
  createModelFromKey,
  createServerModel,
  getAiService,
} from "./api/ai";
import {commsDevRouter} from "./api/commsDev";
import {fileUploadsEnabledForRequest} from "./api/fileUploads";
import {addDevNotificationRoutes} from "./api/notificationsDev";
import {photoLibraryRouter} from "./api/photoLibrary";
import {projectOrgContextPlugin, projectRouter} from "./api/projects";
import {settingsRouter} from "./api/settings";
import {todoRouter} from "./api/todos";
import {usersRouter} from "./api/users";
import {registerUsersTodoStatusTool} from "./api/usersTodoStatus";
import {bindPortEarly, closeEarlyListenHolder} from "./bindPortEarly";
import {isDeployed, isWebsocketService, WEBSOCKETS_DEBUG} from "./conf";
import {consentDefinitions} from "./consentDefinitions";
import {createConsentNotificationsConfig} from "./consentNotifications";
import {exampleAdminHome} from "./exampleAdminConfig";
import {exampleFeatureFlagSegments} from "./featureFlagSegments";
import {openExampleHarness, startExampleHarness} from "./harness/exampleHarness";
import {createExampleJobsApp} from "./jobs/createExampleJobsApp";
import {shouldStartJobsWorkerInApiProcess} from "./jobs/jobsStartWorker";
import {registerJobsWorkerShutdown} from "./jobs/shutdownJobsWorker";
import {resolveExampleMigrationsDir} from "./migrationsDir";
import {AppConfiguration, appConfigurationOptions} from "./models/appConfiguration";
import {Configuration} from "./models/configuration";
import {organizationSettingsSchema} from "./models/organizationSettings";
import {User} from "./models/user";
import {seedDefaultDataOnBoot} from "./scripts/seed-test-data";
import "./types/models/organizationSettingsTypes";
import {resolveTwilioSmsEnvConfig} from "./twilioSmsEnv";
import {resolveTwilioVerifyEnvConfig} from "./twilioVerifyEnv";
import type {UserDocument} from "./types/models/userTypes";
import {
  buildBetterAuthConfig,
  getAuthProvider,
  getCorsOrigins,
  getFrontendUrl,
} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";
import {parseObservabilityPriceMap} from "./utils/observabilityConfig";
import {createExampleInboundWebhooks} from "./webhooksExample";

const BOOT_START_TIME = process.hrtime();
const notificationsApp = new NotificationsApp({
  getComms: getCommsService,
  userModel: User,
});

type RegisterRoutesWithOptions = (
  router: express.Router,
  options?: Partial<ModelRouterOptions<unknown>>
) => void;

const createOpenApiAwareRouteRegistration = (
  registerRoutes: RegisterRoutesWithOptions
): ModelRouterRegistration => {
  const buildRouter = (openApi?: unknown): express.Router => {
    const router = express.Router();
    const routeOptions = openApi ? ({openApi} as Partial<ModelRouterOptions<unknown>>) : undefined;
    registerRoutes(router, routeOptions);
    return router;
  };

  const registration: ModelRouterRegistration = {
    __type: "modelRouter",
    _buildWithContext: ({openApi}) => buildRouter(openApi),
    model: {} as ModelRouterRegistration["model"],
    options: {} as ModelRouterRegistration["options"],
    path: "/",
    // Placeholder router; TerrenoApp uses _buildWithContext during registration.
    router: express.Router(),
  };
  return registration;
};

/**
 * Boots the example backend. Pass `existingServer` to have Terreno attach the app and
 * socket.io to a server it does not listen on — how Vercel Functions serve it, WebSocket
 * upgrades included. The process-owned workers (harness runner) only start when this
 * process owns the listener.
 */
export const start = async (
  skipListen = false,
  existingServer?: http.Server
): Promise<express.Application> => {
  // Cloud Run probes PORT as soon as the process starts. Bind before Mongo so a
  // slow connect/seed cannot fail the revision. A host-owned server is already reachable.
  const ownsListener = !skipListen && !existingServer;
  const httpServer =
    existingServer ?? (ownsListener ? await bindPortEarly(process.env.PORT || "9000") : undefined);

  // Connect to MongoDB first
  await connectToMongoDB();
  await access.roles.seedDefaults();
  await backfillAdmins({
    access,
    userModel: User,
    wetRun: process.env.RBAC_BACKFILL_ADMINS === "true",
  });

  // Sync default consent forms on startup
  await syncConsents(consentDefinitions).catch((err: unknown) => {
    logger.warn(`Failed to sync consent forms on startup: ${err}`);
  });

  // Enable OpenAPI request validation. Strips unknown properties and logs them.
  configureOpenApiValidator({
    onAdditionalPropertiesRemoved: (props: string[], req: {method: string; path: string}) => {
      const msg = `Stripped properties: ${props.join(", ")} on ${req.method} ${req.path}`;
      logger.warn(msg);
      try {
        Sentry.captureMessage(msg);
      } catch {
        // Sentry may not be initialized yet
      }
    },
  });

  const authProvider = getAuthProvider();
  logger.info(
    `Starting server on port ${process.env.PORT}, deployed: ${isDeployed}, authProvider: ${authProvider}`
  );

  if (!isDeployed) {
    checkModelsStrict();
  }

  try {
    const betterAuthConfig = buildBetterAuthConfig();

    const adminWebsocketsDebug = await AppConfiguration.getConfig("debug.websocketsDebug");
    const websocketsDebug = WEBSOCKETS_DEBUG || adminWebsocketsDebug === true;

    registerOrganizationSettings(organizationSettingsSchema);

    // Run the example as a dedicated gateway when a private upstream is configured, or with
    // MCP_GATEWAY=true to start empty and add servers from the admin console.
    const gatewayUrl = process.env.MCP_GATEWAY_UPSTREAM;
    const gatewayEnabled = Boolean(gatewayUrl) || process.env.MCP_GATEWAY === "true";
    const curated = [
      {label: "Search logs", name: "gcp_query_logs", scope: "logs.read"},
      {label: "Search issues", name: "sentry_search_issues", scope: "issues.read"},
      {label: "Query metrics", name: "gcp_query_metrics", scope: "metrics.read"},
      {label: "Search error groups", name: "gcp_list_error_groups", scope: "errors.read"},
      {
        label: "List Cloud Run services",
        name: "gcp_list_cloud_run_services",
        scope: "services.read",
      },
      {
        label: "Search deployments",
        name: "vercel_list_deployments",
        scope: "deployments.read",
      },
      {label: "Search builds", name: "expo_list_builds", scope: "builds.read"},
    ];
    const discovered = gatewayUrl
      ? await discoverGatewayGrants({
          bearer: () => process.env.MCP_GATEWAY_BEARER ?? "",
          url: gatewayUrl,
        })
      : [];
    const gateway = gatewayEnabled
      ? createManagedGateway({
          consentUrl: process.env.MCP_OAUTH_CONSENT_URL ?? `${getFrontendUrl()}/oauth/consent`,
          grants: discovered.map((grant) => {
            const tool = grant.tools[0];
            const known = curated.find((item) => item.name === tool.name);
            return known
              ? {
                  label: known.label,
                  scope: known.scope,
                  tools: [
                    {...tool, description: known.label, input: {query: z.string().min(1).max(500)}},
                  ],
                }
              : grant;
          }),
          issuer: process.env.PUBLIC_API_URL ?? "http://localhost:4000",
          userModel: User,
        })
      : undefined;
    const mcpClientPolicy = {
      allowedRedirectHosts: ["claude.ai", "chatgpt.com", "localhost", "127.0.0.1"],
      dynamicClientRegistration: true,
      isEnabled: async () => (await AppConfiguration.getConfig("mcp.oauthEnabled")) !== false,
    };
    const terraApp = new TerrenoApp({
      accessControl: access,
      authOptions: {
        profileWritableFields: ["name", "email"],
        publicAppUrl: getFrontendUrl(),
        sendMail: async (message) => {
          await getCommsService().sendMail(message);
        },
      },
      // Reflect specific web origins (never "*") so Better Auth's credentialed
      // cross-origin requests from the Expo web frontend pass the browser CORS check.
      corsOrigin: getCorsOrigins(),
      httpServer,
      // Cloud Run captures stdout/stderr. Keeping the console transport avoids making
      // startup depend on LoggingWinston network/auth callbacks before the port opens.
      loggingOptions: {
        disableConsoleColors: isDeployed,
        disableFileLogging: isDeployed,
        level: Configuration.get<string>("LOGGING_LEVEL") as "debug" | "info" | "warn" | "error",
        logRequests: Boolean(!isDeployed),
      },
      ...gateway?.settings,
      // Gateway consent uses per-client scopes, which cannot use the builtin CIMD consent flow.
      // Opt-in OAuth for remote MCP clients with the read/write grant presets. Consent runs on
      // MCP_OAUTH_CONSENT_URL (example-frontend's /oauth/consent in e2e), defaulting to the admin
      // SPA's built-in screen. MCP_OAUTH_CIMD=true also accepts Claude's published identity and
      // serves the API's own consent page (password + TOTP, admins only), which needs Better Auth.
      mcpOAuth: gateway
        ? {...gateway.settings.mcpOAuth, ...mcpClientPolicy}
        : process.env.MCP_OAUTH_ENABLED === "true" && process.env.PUBLIC_API_URL
          ? {
              ...mcpClientPolicy,
              consentUrl:
                process.env.MCP_OAUTH_CONSENT_URL ??
                `${process.env.PUBLIC_API_URL}/console/oauth/consent`,
              enabled: true,
              grants: "readWrite",
              issuer: process.env.PUBLIC_API_URL,
              ...(process.env.MCP_OAUTH_CIMD === "true"
                ? {
                    clientIdMetadataDocuments: {
                      allowedClientIds: [
                        "https://claude.ai/oauth/mcp-oauth-client-metadata",
                        "https://claude.ai/oauth/claude-code-client-metadata",
                      ],
                      // Runtime switch: Configuration > mcp.claudeIdentityEnabled. Defaults to on.
                      isEnabled: async () =>
                        (await AppConfiguration.getConfig("mcp.claudeIdentityEnabled")) !== false,
                    },
                    consent: {mode: "builtin", requireAdmin: true},
                  }
                : {}),
            }
          : undefined,
      mcpRequestLog: {enabled: true, retentionDays: 30},
      mcpRequireAuth: true,
      mcpServiceTokens: {
        enabled: true,
        publicMcpUrl: process.env.PUBLIC_API_URL ?? process.env.BETTER_AUTH_URL,
      },
      mcpToolSettings: !gateway,
      migrations: {dir: resolveExampleMigrationsDir()},
      openApiAccess: process.env.NODE_ENV === "development" ? "public" : "admin",
      organizations: {
        settingsSchema: organizationSettingsSchema,
      },
      // The limiter is on by default. Deployed: Cloud Run is one Google Front End hop, so
      // trust it to key unauthenticated traffic by client IP. Local dev, Playwright, and
      // Maestro log in many times from one IP, so the limiter is off there.
      rateLimit: isDeployed ? {trustProxy: 1} : false,
      signupEnabled: betterAuthConfig
        ? betterAuthConfig.signUp?.mode === "open"
        : process.env.AUTH_SIGN_UP === "open",
      skipListen,
      userModel: User,
    }).configure(AppConfiguration, appConfigurationOptions);

    registerUsersTodoStatusTool();

    // Build inbound webhooks before CommsApp so Twilio/SendGrid routes can be added,
    // then register the plugin after CommsApp so those routes are mounted.
    const inboundWebhooks = createExampleInboundWebhooks();

    // Register Better Auth first: registrations mount in order, so its session
    // middleware must be installed before any routes (admin, SPA, model routers)
    // that rely on req.user being populated from the better-auth session.
    if (betterAuthConfig) {
      terraApp.register(
        new BetterAuthApp({
          config: betterAuthConfig,
          userModel: User,
        })
      );
    }

    if (gateway) {
      terraApp.register(gateway.router);
    }
    terraApp
      .register(rbacRouter({access, userModel: User}))
      .register(createOpenApiAwareRouteRegistration(addAiRoutes))
      .register(aiModelsRouter)
      .register(settingsRouter)
      .register(createOpenApiAwareRouteRegistration(addDevNotificationRoutes))
      .register(todoRouter)
      .register(photoLibraryRouter)
      .register(projectOrgContextPlugin)
      .register(projectRouter)
      .register(usersRouter);
    if (commsDevRouter) {
      terraApp.register(commsDevRouter);
    }
    terraApp
      // SyncApp mounts the @terreno/syncdb HTTP routes (/sync/snapshot, /sync/mutate,
      // /sync/key) and publishes getUserScopes so RealtimeApp's socket handlers can
      // resolve tenant streams from active organization memberships.
      .register(
        new SyncApp({
          accessControl: access,
          getUserScopes: async (user) => {
            const memberships = await Membership.findActiveForUser(user.id);
            return memberships.map((membership) => String(membership.organizationId));
          },
        })
      )
      .register(new VersionCheckPlugin())
      .register(
        new HealthApp({
          check: async () => {
            const mongoConnected = mongoose.connection.readyState === 1;
            return {
              details: {
                database: mongoConnected ? "connected" : "disconnected",
                uptime: process.uptime(),
              },
              healthy: mongoConnected,
            };
          },
        })
      );

    // Kept so FeatureFlagsApp live updates emit on the same socket the syncdb client uses.
    let realtimeApp: RealtimeApp | undefined;
    if (isWebsocketService) {
      realtimeApp = new RealtimeApp({
        changeStream: {
          ignoredCollections: ["socketio", "sessions", "socketio_realtime"],
        },
        debug: websocketsDebug,
        // Required by the tenant-scoped `projects` sync stream: socket authorization
        // must load the persisted user id before Membership-based tenant streams resolve.
        userModel: User,
      });
      terraApp.register(realtimeApp);
    } else {
      logger.info("RealtimeApp disabled because BACKEND_SERVICE is not websockets/all");
    }

    if (process.env.COMMS_ENABLED !== "false") {
      const sendGridApiKey = process.env.SENDGRID_API_KEY;
      const mailProvider = sendGridApiKey
        ? new SendGridMailProvider({
            apiKey: sendGridApiKey,
            fromEmail: process.env.COMMS_DEFAULT_FROM,
            fromName: process.env.COMMS_DEFAULT_FROM_NAME,
            ...(process.env.SENDGRID_SANDBOX_MODE === "true" ? {sandboxMode: true} : {}),
          })
        : isDeployed
          ? undefined
          : new ConsoleMailProvider();
      // Inject the SDK client so `bun build --compile` (Cloud Run image) embeds
      // `expo-server-sdk`. `ExpoPushProvider`'s default path uses createRequire
      // and is missing from the compiled binary.
      const expoAccessToken = process.env.EXPO_ACCESS_TOKEN;
      const pushProvider = new ExpoPushProvider({
        accessToken: expoAccessToken,
        client: new Expo(
          expoAccessToken ? {accessToken: expoAccessToken} : {}
        ) as unknown as ExpoPushClient,
        isExpoPushToken: (token: string): boolean => Expo.isExpoPushToken(token),
        onDeadToken: async (token: string): Promise<void> => {
          await getCommsService().deactivatePushToken(token);
        },
        onDeliveryEvent: async (event): Promise<void> => {
          await getCommsService().recordDeliveryEvent(event);
        },
      });

      const twilioSmsConfig = resolveTwilioSmsEnvConfig();
      const twilioVerifyConfig = resolveTwilioVerifyEnvConfig();
      const twilioCreds = twilioSmsConfig ?? twilioVerifyConfig;
      // Inject the SDK client so `bun build --compile` (Cloud Run image) embeds
      // `twilio`. The adapters' default path uses createRequire and is missing
      // from the compiled binary.
      const twilioClient = twilioCreds
        ? twilio(twilioCreds.accountSid, twilioCreds.authToken)
        : undefined;
      const twilioSmsProvider = twilioSmsConfig
        ? new TwilioSmsProvider({
            ...twilioSmsConfig,
            ...(twilioClient ? {client: twilioClient as unknown as TwilioSmsClient} : {}),
          })
        : undefined;
      const smsProvider = twilioSmsProvider ?? (isDeployed ? undefined : new ConsoleSmsProvider());

      const twilioVerifyProvider = twilioVerifyConfig
        ? new TwilioVerifyProvider({
            ...twilioVerifyConfig,
            ...(twilioClient ? {client: twilioClient as unknown as TwilioVerifyClient} : {}),
          })
        : undefined;
      const verificationProvider =
        twilioVerifyProvider ?? (isDeployed ? undefined : new ConsoleVerificationProvider());
      const inboundWebhookPublicUrl = (
        process.env.PUBLIC_API_URL ??
        process.env.COMMS_WEBHOOK_PUBLIC_URL ??
        ""
      ).replace(/\/$/, "");

      terraApp.register(
        new CommsApp(
          isDeployed
            ? {
                beforeSend: async (context) => {
                  const notificationResult = await notificationsBeforeSend({
                    channel: context.channel,
                    userId: context.userId,
                  });
                  if (notificationResult?.cancel) {
                    return {cancel: true};
                  }
                  return undefined;
                },
                ...(mailProvider ? {mail: mailProvider} : {}),
                ...(smsProvider ? {sms: smsProvider} : {}),
                ...(verificationProvider ? {verification: verificationProvider} : {}),
                defaultFrom: process.env.COMMS_DEFAULT_FROM,
                push: pushProvider,
                webhooks: inboundWebhooks,
                ...(inboundWebhookPublicUrl ? {webhookPublicUrl: inboundWebhookPublicUrl} : {}),
              }
            : {
                beforeSend: async (context) => {
                  const notificationResult = await notificationsBeforeSend({
                    channel: context.channel,
                    userId: context.userId,
                  });
                  if (notificationResult?.cancel) {
                    return {cancel: true};
                  }
                  return undefined;
                },
                defaultFrom: process.env.COMMS_DEFAULT_FROM,
                mail: mailProvider ?? new ConsoleMailProvider(),
                push: pushProvider,
                sms: smsProvider ?? new ConsoleSmsProvider(),
                verification: verificationProvider ?? new ConsoleVerificationProvider(),
                webhooks: inboundWebhooks,
                ...(inboundWebhookPublicUrl ? {webhookPublicUrl: inboundWebhookPublicUrl} : {}),
              }
        )
      );
    }

    terraApp.register(inboundWebhooks);

    terraApp
      .register(
        new FeatureFlagsApp({
          liveUpdates: {
            socketIoServer: () => realtimeApp?.getIo() ?? null,
          },
          segments: exampleFeatureFlagSegments,
        })
      )
      // Cloud Run sits behind one Google Front End hop. Trusting it makes req.ip the real
      // client address so the per-IP upload limit below cannot be bypassed or shared.
      .register({
        register: (app: express.Application): void => {
          if (isDeployed) {
            app.set("trust proxy", 1);
          }
        },
      })
      .register(
        new DocumentStorageApp({
          // Public demo: any signed-in user gets a private `users/<id>/` folder.
          access: "authenticated",
          basePath: "/documents",
          bucketName: process.env.GCS_BUCKET ?? "",
          fileUploadsEnabled: fileUploadsEnabledForRequest,
          // PR previews share the bucket; a per-PR prefix keeps their files apart.
          folderPrefix: process.env.GCS_FOLDER_PREFIX,
          // One upload per IP per minute. Mongo store so the limit holds across instances.
          uploadRateLimit: {max: 1, store: "mongo", windowMs: 60_000},
        })
      )
      .register(new AuditApp())
      // Platform account recovery at /users/:id/security/* (operators and superadmins).
      // Needs AuditApp: every recovery action writes a security AuditEvent.
      .register(new AccountSecurityApp({accessControl: access}))
      .register(new AIAdminApp());

    const exampleJobsApp = createExampleJobsApp({accessControl: access});
    terraApp.register(exampleJobsApp);

    // Before AdminApp, so HarnessApp's approvals inbox joins the admin sidebar. Skipped
    // (with a warning) when Mongo is not a replica set, as in the unit tests.
    const exampleHarness = await openExampleHarness();
    if (exampleHarness) {
      terraApp.register(new HarnessApp({harness: exampleHarness}));
    }

    terraApp
      .register(
        new ObservabilityApp({
          accessControl: access,
          aiService: getAiService(),
          aiServiceFactory: (modelId) => {
            const model = createServerModel(modelId);
            if (!model) {
              return undefined;
            }
            return new AIService({model});
          },
          // Thumbs-down feedback queues for the human evaluator the boot seed installs.
          feedbackReview: {evaluatorName: "correctness-human"},
          plugins: [createLocalObservabilityPlugin()],
          priceMap: parseObservabilityPriceMap(process.env.AI_OBS_PRICE_MAP_JSON),
          requestAiServiceFactory: ({apiKey, modelId}) => {
            if (!apiKey) {
              return undefined;
            }
            return new AIService({model: createModelFromKey(apiKey, modelId)});
          },
        })
      )
      .register(
        new AdminApp({
          accessControl: access,
          customScreens: [
            ...(gateway?.customScreens ?? []),
            {
              adminAccess: {action: "syncLab", resource: "adminScreen"},
              description: "Stress-test the local-first sync layer",
              displayName: "SyncDB Load Lab",
              group: "Developer tools",
              name: "sync-lab",
            },
          ],
          home: exampleAdminHome,
          migrations: {dir: resolveExampleMigrationsDir()},
          models: mcpAdminModels({requestLog: true, toolSettings: true}),
          organizations: true,
          scripts: [...adminScripts, ...mcpAdminScripts()],
        })
      )
      .register(
        new ConsentApp({
          // Staff whose roles grant consentResponse:signOnBehalf may sign consent for others.
          accessControl: access,
          auditTrail: true,
          // Console providers in dev, real ones when configured; resolved at send time.
          ...createConsentNotificationsConfig({
            sendMail: (message, options) => getCommsService().sendMail(message, options),
            sendPushToUser: (message) => getCommsService().sendPushToUser(message),
          }),
          resolveConsentForms: (user, forms) => (user.admin ? [] : forms),
          supportedLocales: ["en", "es"],
        })
      )
      .register(notificationsApp)
      .register(
        new AnnouncementsApp({
          adminOverviewPermissions: [access.permission({adminAnnouncement: ["read"]})],
          defaultAcknowledgementPolicy: "dismiss-only",
          help: {enabled: true},
          // audienceType staff/patient/all is composed inside the plugin via matchAudienceByType.
          isStaff: (user) => (user as UserDocument).admin === true,
          matchAudience: (user, announcement) => {
            const audience = announcement.audience as {organizationIds?: string[]} | undefined;
            const requiredOrganizationIds = audience?.organizationIds;
            if (!requiredOrganizationIds?.length) {
              return true;
            }
            const userOrganizationIds = (user as UserDocument).organizationIds ?? [];
            return requiredOrganizationIds.some((organizationId) =>
              userOrganizationIds.includes(organizationId)
            );
          },
          uploadToken: process.env.ANNOUNCEMENTS_UPLOAD_TOKEN,
        })
      );

    // Register the standalone admin SPA serve plugin when opted in. Gated on an env
    // flag so it stays off in tests and for backend-only consumers.
    if (process.env.ADMIN_SPA_ENABLED === "true") {
      terraApp.register(
        new AdminSpaServeApp({
          appConfig: {
            brandName: "Terreno Example",
            primaryColor: "#7C3AED",
            providers: ["email", "google"],
          },
          basePath: "/console",
          devProxyTarget: process.env.ADMIN_SPA_DEV_PROXY,
          // Compiled deploys (Cloud Run) must point at the bundled SPA export, since the
          // plugin's __dirname-relative default cannot resolve inside a bun-compiled binary.
          distDir: process.env.ADMIN_SPA_DIST_DIR,
        })
      );
    }

    const isPrPreviewDatabase = Boolean(
      process.env.MONGO_DB_NAME?.startsWith("terreno-example-pr-")
    );

    // PR preview deploys smoke-test /health before Cloud Run's startup budget; seed after listen.
    if (!isPrPreviewDatabase) {
      await seedDefaultDataOnBoot({isDeployed});
    }

    const app = terraApp.start();

    if (isPrPreviewDatabase) {
      void seedDefaultDataOnBoot({isDeployed}).catch((error: unknown) => {
        logger.error("PR preview default seed failed", {error});
      });
    }

    // A host-owned server takes traffic as soon as this returns, so finish the sync
    // indexes and startup migrations first instead of racing the first requests.
    if (existingServer) {
      await terraApp.whenReady();
    }

    if (
      shouldStartJobsWorkerInApiProcess({
        jobsStartWorkerEnv: process.env.JOBS_START_WORKER,
        // A host-owned server (Vercel Functions) freezes between requests, so a polling
        // worker would stall mid-job. Run `bun run jobs:worker` elsewhere instead.
        skipListen: !ownsListener,
      })
    ) {
      await terraApp.whenReady();
      try {
        await exampleJobsApp.startWorker();
        registerJobsWorkerShutdown(exampleJobsApp);
        logger.info(
          "[jobs] Worker started in API process (set JOBS_START_WORKER=false when using jobs:worker)"
        );
      } catch (error: unknown) {
        logger.error(`[jobs] In-process worker failed to start; HTTP server remains up: ${error}`);
      }
    } else if (ownsListener) {
      logger.info(
        "[jobs] API-process worker disabled (JOBS_START_WORKER=false); use bun run jobs:worker if needed"
      );
    }

    if (ownsListener) {
      await startExampleHarness();
    }

    // Log total boot time
    const totalBootTime = process.hrtime(BOOT_START_TIME);
    const totalBootTimeMs = Math.round(totalBootTime[0] * 1000 + totalBootTime[1] * 0.000001);
    logger.debug(`Total server boot completed in ${totalBootTimeMs}ms`);
    return app;
  } catch (error) {
    logger.error(`Error setting up server: ${error}`);
    if (httpServer && ownsListener) {
      await closeEarlyListenHolder(httpServer);
    }
    throw error;
  }
};

process.on("unhandledRejection", (error: unknown) => {
  logger.error(`unhandledRejection: ${(error as Error).message}\n${(error as Error).stack}`);
  Sentry.captureException(error);
});

process.on("uncaughtException", (error: unknown) => {
  logger.error(`uncaughtException: ${(error as Error).message}\n${(error as Error).stack}`);
  Sentry.captureException(error);
});
