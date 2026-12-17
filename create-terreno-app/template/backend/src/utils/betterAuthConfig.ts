import {
  APIError,
  type AuthProvider,
  type BetterAuthAccountLinkingMode,
  type BetterAuthConfig,
  type BetterAuthPasskeyConfig,
  logger,
} from "@terreno/api";

const DEFAULT_BETTER_AUTH_URL = "http://localhost:4000";
const DEFAULT_FRONTEND_URL = "http://localhost:8082";
const DEFAULT_WEB_ORIGINS = ["http://localhost:8082", "http://127.0.0.1:8082"];
const APP_SCHEMES = ["terreno-template-app://", "exp://"];

/** Name authenticator apps and passkey prompts show for this app. */
export const APP_NAME = "Terreno Template App";

const ACCOUNT_LINKING_MODES: readonly BetterAuthAccountLinkingMode[] = [
  "verified-email",
  "explicit",
  "never",
];
const SIGN_UP_MODES: readonly ("open" | "closed")[] = ["open", "closed"];
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const getAuthProvider = (): AuthProvider => {
  const provider = process.env.AUTH_PROVIDER as AuthProvider | undefined;
  return provider ?? "better-auth";
};

/** The web app's public URL (`FRONTEND_URL`), used for auth mail links and passkeys. */
export const getFrontendUrl = (): string => process.env.FRONTEND_URL || DEFAULT_FRONTEND_URL;

/** The `FRONTEND_URL` origin, or undefined when it is not a URL (passkey setup reports that). */
const getFrontendOrigin = (): string | undefined => {
  try {
    return new URL(getFrontendUrl()).origin;
  } catch {
    return undefined;
  }
};

/**
 * Web origins for CORS and `trustedOrigins`: the dev origins, the `FRONTEND_URL` origin, and
 * each `CORS_ORIGINS` entry.
 */
export const getWebOrigins = (): string[] => {
  const origins = new Set<string>(DEFAULT_WEB_ORIGINS);
  const frontendOrigin = getFrontendOrigin();
  if (frontendOrigin) {
    origins.add(frontendOrigin);
  }
  const fromEnv = process.env.CORS_ORIGINS?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (const origin of fromEnv ?? []) {
    origins.add(origin);
  }
  return [...origins];
};

/** `AUTH_ACCOUNT_LINKING`: `verified-email` (default), `explicit`, or `never`. */
const getAccountLinkingMode = (): BetterAuthAccountLinkingMode => {
  const value = process.env.AUTH_ACCOUNT_LINKING || "verified-email";
  const mode = ACCOUNT_LINKING_MODES.find((candidate) => candidate === value);
  if (!mode) {
    throw new APIError({
      status: 500,
      title: `AUTH_ACCOUNT_LINKING must be one of ${ACCOUNT_LINKING_MODES.join(", ")}`,
    });
  }
  return mode;
};

/** `AUTH_SIGN_UP`: `open` or `closed` (default). */
const getSignUpMode = (): "open" | "closed" => {
  const value = process.env.AUTH_SIGN_UP || "closed";
  const mode = SIGN_UP_MODES.find((candidate) => candidate === value);
  if (!mode) {
    throw new APIError({status: 500, title: "AUTH_SIGN_UP must be open or closed"});
  }
  return mode;
};

const isOnRpID = (hostname: string, rpID: string): boolean =>
  hostname === rpID || hostname.endsWith(`.${rpID}`);

/**
 * Passkeys are bound to `PASSKEY_RP_ID`, or to the `FRONTEND_URL` host when it is unset. The
 * `FRONTEND_URL` origin always uses them; a CORS origin joins only when its host is the rpID or a
 * subdomain of it, because a browser refuses a passkey anywhere else.
 */
const buildPasskeyConfig = (): BetterAuthPasskeyConfig => {
  let frontend: URL;
  try {
    frontend = new URL(getFrontendUrl());
  } catch {
    throw new APIError({status: 500, title: "FRONTEND_URL must be an http(s) URL"});
  }
  if (frontend.protocol !== "http:" && frontend.protocol !== "https:") {
    throw new APIError({status: 500, title: "FRONTEND_URL must be an http(s) URL"});
  }
  const rpID = process.env.PASSKEY_RP_ID || frontend.hostname;
  if (!isOnRpID(frontend.hostname, rpID)) {
    throw new APIError({
      status: 500,
      title: `PASSKEY_RP_ID "${rpID}" must be the FRONTEND_URL host or a parent domain of it`,
    });
  }
  const origins = new Set<string>([frontend.origin]);
  for (const origin of getWebOrigins()) {
    try {
      const url = new URL(origin);
      if (url.origin === origin && isOnRpID(url.hostname, rpID)) {
        origins.add(origin);
      }
    } catch {
      // A malformed CORS origin can never use a passkey.
    }
  }
  return {origin: [...origins], rpID, rpName: APP_NAME};
};

let warnedPasskeysOnLoopback = false;

/**
 * The passkey config, or undefined in production while `FRONTEND_URL` is still a loopback URL:
 * passkeys bound to `localhost` can never work for a deployed web app, so the login screen
 * should not offer them.
 */
const buildDeployablePasskeyConfig = (): BetterAuthPasskeyConfig | undefined => {
  const passkey = buildPasskeyConfig();
  if (process.env.NODE_ENV !== "production") {
    return passkey;
  }
  if (!LOOPBACK_HOSTS.has(new URL(passkey.origin[0]).hostname)) {
    return passkey;
  }
  if (!warnedPasskeysOnLoopback) {
    warnedPasskeysOnLoopback = true;
    logger.warn("Passkeys are off: set FRONTEND_URL to the deployed web app's URL to turn them on");
  }
  return undefined;
};

export const buildBetterAuthConfig = (): BetterAuthConfig | undefined => {
  if (getAuthProvider() !== "better-auth") {
    return undefined;
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || (process.env.NODE_ENV === "production" && secret.endsWith("-dev-only-32chars"))) {
    throw new Error("BETTER_AUTH_SECRET is required when AUTH_PROVIDER=better-auth");
  }

  // The auth suite: env tunes the linking and sign-up policy; the rest is on.
  const config: BetterAuthConfig = {
    accountLinking: {mode: getAccountLinkingMode()},
    baseURL: process.env.BETTER_AUTH_URL ?? DEFAULT_BETTER_AUTH_URL,
    crossDomainCookies: process.env.CROSS_DOMAIN_AUTH_COOKIES === "true",
    enabled: true,
    lastLoginMethod: true,
    multiSession: {},
    nativeApps: true,
    publicAppUrl: getFrontendUrl(),
    secret,
    signUp: {mode: getSignUpMode()},
    trustedOrigins: [...APP_SCHEMES, ...getWebOrigins()],
    twoFactor: {issuer: APP_NAME, trustDeviceDays: 30},
  };
  const passkey = buildDeployablePasskeyConfig();
  if (passkey) {
    config.passkey = passkey;
  }
  return config;
};
