import {AdminApp, type AdminModelConfig} from "@terreno/admin-backend";
import {
  AccountSecurityApp,
  AuditApp,
  BetterAuthApp,
  checkModelsStrict,
  logger,
  Membership,
  RealtimeApp,
  SyncApp,
  TerrenoApp,
} from "@terreno/api";
import {HealthApp} from "@terreno/api-health";
import type express from "express";
import mongoose from "mongoose";
import {access} from "./access";
// terreno:example-start
import {todoRouter} from "./api/todos";
// terreno:example-end
import {userRouter} from "./api/users";
import {AppConfiguration} from "./models/appConfiguration";
import {organizationSettingsSchema} from "./models/organizationSettings";
// terreno:example-start
import {Todo} from "./models/todo";
// terreno:example-end
import {User} from "./models/user";
import "./types/models/organizationSettingsTypes";
import {buildBetterAuthConfig, getWebOrigins} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";

const isDeployed = process.env.NODE_ENV === "production";

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  logger.info(`Starting Terreno Template App server on port ${process.env.PORT || 4000}`);

  if (!isDeployed) {
    checkModelsStrict();
  }

  await access.roles.seedDefaults();

  const betterAuthConfig = buildBetterAuthConfig();

  const terraApp = new TerrenoApp({
    accessControl: access,
    // Self-service PATCH /auth/me may only change these fields.
    authOptions: {profileWritableFields: ["name", "email"]},
    corsOrigin: getWebOrigins(),
    legacyAuth: false,
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    mcpRequireAuth: true,
    openApiAccess:
      process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test"
        ? "public"
        : "admin",
    organizations: {
      settingsSchema: organizationSettingsSchema,
    },
    rateLimit: isDeployed ? {trustProxy: 1} : false,
    secureDefaults: "enforce",
    signupEnabled: betterAuthConfig?.signUp?.mode === "open",
    skipListen,
    userModel: User,
  }).configure(AppConfiguration);

  if (betterAuthConfig) {
    terraApp.register(
      new BetterAuthApp({
        config: betterAuthConfig,
        userModel: User,
      })
    );
  }

  // Account recovery for operators at /users/:id/security/*. Needs AuditApp: every recovery
  // action writes a security AuditEvent.
  terraApp.register(new AuditApp()).register(new AccountSecurityApp({accessControl: access}));

  // terreno:example-start
  terraApp.register(todoRouter);
  // terreno:example-end

  const adminModels: AdminModelConfig[] = [
    {
      displayName: "Users",
      listFields: ["email", "name", "admin", "created"],
      model: User,
      routePath: "/users",
    },
  ];
  // terreno:example-start
  adminModels.push({
    displayName: "Todos",
    listFields: ["title", "completed", "ownerId", "created"],
    // Registered-name lookup: the String _id model is not assignable to AdminApp's Model<any>.
    model: mongoose.model(Todo.modelName),
    routePath: "/todos",
  });
  // terreno:example-end

  return terraApp
    .register(userRouter)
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
    )
    .register(
      new AdminApp({
        models: adminModels,
      })
    )
    .register(
      new SyncApp({
        accessControl: access,
        getUserScopes: async (user) => {
          const memberships = await Membership.findActiveForUser(user.id);
          return memberships.map((membership) => String(membership.organizationId));
        },
      })
    )
    .register(
      new RealtimeApp({
        userModel: User,
      })
    )
    .start();
};

start().catch((error) => {
  logger.error(`Fatal error starting server: ${error}`);
});
