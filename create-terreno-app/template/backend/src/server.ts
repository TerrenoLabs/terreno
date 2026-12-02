import {AdminApp} from "@terreno/admin-backend";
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
import {userRouter} from "./api/users";
import {AppConfiguration} from "./models/appConfiguration";
import {organizationSettingsSchema} from "./models/organizationSettings";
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
    corsOrigin: getWebOrigins(),
    legacyAuth: false,
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    organizations: {
      settingsSchema: organizationSettingsSchema,
    },
    rateLimit: isDeployed ? {trustProxy: 1} : false,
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
        models: [
          {
            displayName: "Users",
            listFields: ["email", "name", "admin", "created"],
            model: User,
            routePath: "/users",
          },
        ],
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
