import {readFileSync} from "node:fs";

import {clearRawAccessRecords, getRawAccessRecords} from "./http/context";
import {loadMongoose} from "./lazyMongoose";
import {logger} from "./logger";
import {resolveMcpOAuthOption} from "./mcp/oauthMetadata";
import {resolveMcpServiceTokensOption} from "./mcp/serviceTokens";
import {DEPLOYMENT_BASELINE_URL, describeMongoConnectionFailure} from "./mongoDiagnosis";
import {getSyncRegistry} from "./sync/registry";
import type {TerrenoApp} from "./terrenoApp";

export type DoctorSeverity = "error" | "warning";
export type DoctorTransport = "express" | "fetch";

/** One boot problem. `code` is a catalog key, so one docs lookup explains it. */
export interface DoctorProblem {
  code: string;
  message: string;
  fix: string;
  severity: DoctorSeverity;
}

export interface DoctorOptions {
  /** Which server runs the app. `fetch` turns Express-only pieces into errors. Default `express`. */
  transport?: DoctorTransport;
  /** Model names exempt from the strict-schema check. Default: the app's `doctor.ignoredModels`. */
  ignoredModels?: string[];
  /** Set false to leave the strict-schema check out of the report. Default true. */
  strictModels?: boolean;
  /**
   * Path to the generated `syncDbSdk.ts`; the stale-collection check runs only when it is set.
   * Default: the app's `doctor.syncSdkPath`.
   */
  syncSdkPath?: string;
  /** Forget the recorded `ctx.raw` reads after reporting them, so the next report starts clean. */
  resetRawAccess?: boolean;
}

const REQUIRED_ENV_VARS = [
  "TOKEN_SECRET",
  "TOKEN_ISSUER",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
] as const;

// The JWT and session secrets are read only by legacy Passport/JWT auth.
const checkEnv = (app: TerrenoApp): DoctorProblem[] => {
  if (app.getOptions().legacyAuth === false) {
    return [];
  }
  const missing = REQUIRED_ENV_VARS.filter((name) => !process.env[name]);
  return missing.map((name) => ({
    code: "env-missing",
    fix: `Set ${name} in the environment (see docs/reference/api.md, Environment Variables).`,
    message: `${name} must be set in env.`,
    severity: "error",
  }));
};

const checkMongo = async (): Promise<DoctorProblem[]> => {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    return [];
  }
  const failure = await describeMongoConnectionFailure({error: new Error("probe"), uri});
  if (failure.kind !== "unreachable" && failure.kind !== "wrongSetName") {
    return [];
  }
  return [
    {
      code: "mongo-unreachable",
      fix: `Start MongoDB or correct MONGO_URI. See ${DEPLOYMENT_BASELINE_URL}`,
      message: failure.message,
      severity: "error",
    },
  ];
};

const checkStrictModels = (ignoredModels: string[]): DoctorProblem[] => {
  const mongoose = loadMongoose();
  if (!mongoose) {
    return [];
  }
  const problems: DoctorProblem[] = [];
  for (const name of mongoose.modelNames()) {
    if (ignoredModels.includes(name)) {
      continue;
    }
    const schema = mongoose.model(name).schema;
    const reasons: string[] = [];
    if (schema.get("toObject")?.virtuals !== true) {
      reasons.push("toObject.virtuals is not true");
    }
    if (schema.get("toJSON")?.virtuals !== true) {
      reasons.push("toJSON.virtuals is not true");
    }
    if (schema.get("strict") !== "throw") {
      reasons.push('strict is not "throw"');
    }
    if (reasons.length === 0) {
      continue;
    }
    problems.push({
      code: "model-not-strict",
      fix: `Create the schema with {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}.`,
      message: `Model ${name}: ${reasons.join(", ")}.`,
      severity: "error",
    });
  }
  return problems;
};

const readSdkCollections = (path: string): string[] | undefined => {
  try {
    const text = readFileSync(path, "utf8");
    const match = /SYNC_COLLECTIONS\s*=\s*\[([^\]]*)\]/.exec(text);
    if (!match) {
      return undefined;
    }
    return Array.from(match[1].matchAll(/["']([^"']+)["']/g), (item) => item[1]);
  } catch {
    return undefined;
  }
};

const checkSyncSdk = (syncSdkPath: string | undefined): DoctorProblem[] => {
  if (!syncSdkPath) {
    return [];
  }
  const known = readSdkCollections(syncSdkPath);
  if (!known) {
    return [];
  }
  const registered = getSyncRegistry().map((entry) => entry.collectionTag);
  const missing = registered.filter((tag) => !known.includes(tag));
  if (missing.length === 0) {
    return [];
  }
  return [
    {
      code: "sync-sdk-stale",
      fix: "Run `bun run sync-sdk` in the frontend to regenerate store/syncDbSdk.ts.",
      message: `Sync collections missing from syncDbSdk.ts: ${missing.join(", ")}.`,
      severity: "warning",
    },
  ];
};

const checkMail = (app: TerrenoApp): DoctorProblem[] => {
  const authOptions = app.getOptions().authOptions;
  if (!authOptions?.sendMail || authOptions.publicAppUrl) {
    return [];
  }
  return [
    {
      code: "public-app-url-missing",
      fix: "Set authOptions.publicAppUrl to the web app's origin so mail links resolve.",
      message: "Mail is configured but authOptions.publicAppUrl is not set.",
      severity: "warning",
    },
  ];
};

const hasRealtime = (app: TerrenoApp): boolean => {
  if (app.getOptions().realtime) {
    return true;
  }
  return app
    .getRegistrations()
    .some((registration) => registration.constructor.name === "RealtimeApp");
};

const checkFetchOnly = (app: TerrenoApp): DoctorProblem[] => {
  const options = app.getOptions();
  const problems: DoctorProblem[] = [];
  const error = (code: string, message: string, fix: string): void => {
    problems.push({code, fix, message, severity: "error"});
  };
  if (hasRealtime(app)) {
    error(
      "realtime-node-only",
      "Realtime (Socket.IO) needs a Node HTTP server and cannot run under toFetch.",
      "Remove `realtime` and RealtimeApp, or serve this app with toExpress."
    );
  }
  // Asking for legacy auth by name is an error; the default only warns, so an app that never set
  // the option still boots under toFetch, without the legacy login routes.
  if (options.legacyAuth === true) {
    error(
      "legacy-auth-node-only",
      "Legacy Passport/JWT auth is Express-only and cannot run under toFetch.",
      "Set `legacyAuth: false` and register BetterAuthApp."
    );
  } else if (options.legacyAuth === undefined) {
    problems.push({
      code: "legacy-auth-node-only",
      fix: "Set `legacyAuth: false` and register BetterAuthApp.",
      message:
        "`legacyAuth` is not set, so legacy Passport/JWT auth is on, but its login, signup, and refresh routes are Express-only and are not served under toFetch.",
      severity: "warning",
    });
  }
  // OAuth, consent, and service-token routes are Express-only. The fetch app serves none of them
  // and its OpenAPI and MCP challenge leave them out, so asking for them is an error.
  if (resolveMcpOAuthOption(options.mcpOAuth, {})) {
    error(
      "express-only-plugin",
      "MCP OAuth (authorization server, metadata, and consent routes) is Express-only and is not served by toFetch.",
      "Remove `mcpOAuth`, or serve this app with toExpress."
    );
  }
  if (resolveMcpServiceTokensOption(options.mcpServiceTokens).enabled) {
    error(
      "express-only-plugin",
      "MCP service tokens (`/mcp/service-tokens`) are Express-only and are not served by toFetch.",
      "Remove `mcpServiceTokens`, or serve this app with toExpress."
    );
  }
  if (options.configureApp) {
    error(
      "express-only-hook",
      "configureApp receives an Express app and is not run under toFetch.",
      "Move the setup into a plugin with fetchRoutes."
    );
  }
  if (app.getMiddlewareCount() > 0) {
    error(
      "express-only-hook",
      "addMiddleware registers Express middleware and is not run under toFetch.",
      "Move the behavior into a hook or a plugin with fetchRoutes."
    );
  }
  for (const registration of app.getRegistrations()) {
    const isRouter = (registration as {__type?: string}).__type === "modelRouter";
    const name = registration.constructor.name;
    if (isRouter) {
      const routerOptions = (registration as {options?: {endpoints?: unknown}}).options;
      if (routerOptions?.endpoints) {
        error(
          "express-only-endpoints",
          `modelRouter at ${(registration as {path: string}).path} sets \`endpoints\`, which is Express-only.`,
          "Replace `endpoints` with collectionActions / instanceActions."
        );
      }
      continue;
    }
    if (name !== "RealtimeApp" && !(registration as {fetchRoutes?: unknown}).fetchRoutes) {
      error(
        "express-only-plugin",
        `${name} registers Express routes and is not served by toFetch.`,
        "Use a plugin that provides fetchRoutes, or serve with toExpress."
      );
    }
  }
  if (options.rateLimit !== false && (options.rateLimit?.store ?? "memory") === "memory") {
    problems.push({
      code: "rate-limit-store-per-instance",
      fix: 'Set rateLimit.store to "redis" or "mongo" so limits are shared across instances.',
      message: "The memory rate-limit store is per instance; limits reset on every cold start.",
      severity: "warning",
    });
  }
  return problems;
};

const checkRawAccess = (transport: DoctorTransport): DoctorProblem[] => {
  const seen = new Set<string>();
  const problems: DoctorProblem[] = [];
  for (const record of getRawAccessRecords()) {
    const key = `${record.source ?? ""}:${record.member}:${record.unavailable === true}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const name = record.source ?? "A hook";
    const read = record.member === "raw" ? "ctx.raw" : `ctx.${record.member}`;
    if (record.unavailable === true && transport === "fetch") {
      problems.push({
        code: "raw-unavailable",
        fix: "Read the value from the hook context instead of ctx.raw.",
        message: `${name} reads ${read}, but no Express request exists under toFetch.`,
        severity: "warning",
      });
    } else if (record.unavailable !== true && transport === "express") {
      problems.push({
        code: "express-only-member",
        fix: "Read the value from the hook context instead of ctx.raw before moving to toFetch.",
        message: `${name} reads ${read}, which only works under Express.`,
        severity: "warning",
      });
    }
  }
  return problems;
};

/** Collects every boot problem at once. Never throws. */
export const runDoctor = async (
  app: TerrenoApp,
  options: DoctorOptions = {}
): Promise<DoctorProblem[]> => {
  const transport = options.transport ?? "express";
  const appDefaults = app.getOptions().doctor ?? {};
  const ignoredModels = options.ignoredModels ?? appDefaults.ignoredModels ?? [];
  const problems: DoctorProblem[] = [
    ...checkEnv(app),
    ...(await checkMongo()),
    ...(options.strictModels === false ? [] : checkStrictModels(ignoredModels)),
    ...checkSyncSdk(options.syncSdkPath ?? appDefaults.syncSdkPath),
    ...checkMail(app),
    ...(transport === "fetch" ? checkFetchOnly(app) : []),
    ...checkRawAccess(transport),
  ];
  if (options.resetRawAccess) {
    clearRawAccessRecords();
  }
  return problems;
};

/** Logs a report: one line per problem, errors at `error`, warnings at `warn`. */
export const logDoctorReport = (problems: DoctorProblem[]): void => {
  for (const problem of problems) {
    const line = `[doctor] ${problem.code}: ${problem.message} Fix: ${problem.fix}`;
    if (problem.severity === "error") {
      logger.error(line);
    } else {
      logger.warn(line);
    }
  }
};

/** Whether a report stops a `toFetch` boot: any error does. */
export const hasBootBlockers = (problems: DoctorProblem[]): boolean =>
  problems.some((problem) => problem.severity === "error");

/** One line per error, for the boot failure's detail. */
export const describeDoctorErrors = (problems: DoctorProblem[]): string =>
  problems
    .filter((problem) => problem.severity === "error")
    .map((problem) => `${problem.code}: ${problem.message} Fix: ${problem.fix}`)
    .join("\n");
