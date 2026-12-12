/**
 * Auth helpers with no route or router imports. The fetch pipeline, the route mounts, the sync
 * executors and Better Auth setup import them from here, so none of those depends on `auth.ts`
 * (which registers routes and so imports the router). `auth.ts` re-exports every name.
 */
import type express from "express";
import {DateTime} from "luxon";
import passport from "passport";
import {APIError} from "./errors";
import {logger} from "./logger";
import {isRbacUserModelName, isWriteKeyForField} from "./rbac/userWriteGuards";
import {getCurrentRequestContext, setRequestContext} from "./requestContext";

// Apps that ran `setupAuth` have Passport strategies registered. Passport's registry is
// process-wide, so the decision to call it is made per Express app.
const passportApps = new WeakSet<object>();

/** Records that `setupAuth` registered Passport strategies for this Express app. */
export const markPassportApp = (app: object): void => {
  passportApps.add(app);
};

// Express sets req.app to a mounted sub-app and records its mount point as `parent`, so a
// sub-app of an app that ran setupAuth is found by walking up. Express apps are functions.
const isPassportApp = (app: unknown): boolean => {
  let current = app;
  while ((typeof current === "object" || typeof current === "function") && current !== null) {
    if (passportApps.has(current)) {
      return true;
    }
    current = "parent" in current ? current.parent : undefined;
  }
  return false;
};

export const authenticateMiddleware = (anonymous = false) => {
  const strategies = ["jwt"];
  if (anonymous) {
    strategies.push("anonymous");
  }
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.user) {
      return next();
    }
    // Without setupAuth (legacyAuth: false) there is no jwt strategy: never call Passport.
    if (!isPassportApp(req.app)) {
      if (anonymous) {
        return next();
      }
      return next(new Error("Unauthorized"));
    }
    // Failures use a custom callback rather than passport's `failWithError`:
    // passport's internal AuthenticationError touches `arguments.callee`,
    // which throws a TypeError in strict-mode contexts — inside
    // `bun build --compile` binaries that turned every 401 into a 500. The
    // plain Error("Unauthorized") below is what apiUnauthorizedMiddleware
    // matches on, so the response contract is unchanged.
    // (The anonymous strategy calls pass(), which skips this callback and
    // continues the chain with no user — same as before.)
    return passport.authenticate(
      strategies,
      {session: false},
      (
        err: Error | null,
        user: NonNullable<express.Request["user"]> | false | null,
        info: unknown
      ) => {
        if (err) {
          return next(err);
        }
        if (!user) {
          return next(new Error("Unauthorized"));
        }
        req.user = user;
        // req.logIn used to populate authInfo; keep that passport-public API
        // intact for downstream consumers.
        req.authInfo = (info ?? {}) as Express.AuthInfo;
        // Only the jwt strategy reaches this callback with a user (anonymous calls pass()).
        if (!getCurrentRequestContext()?.credential) {
          setRequestContext({credential: "jwt"});
        }
        return next();
      }
    )(req, res, next);
  };
};

/**
 * User fields that confer authority or skip security gates. Self-service requests
 * (anonymous signup, `PATCH /me`) must never set them, or any caller could grant
 * themselves admin, an RBAC role, a verified email, or a reset epoch. Elevate users
 * through the admin API or `access.roles.assign` instead.
 */
export const PRIVILEGED_USER_FIELDS = [
  "admin",
  "roles",
  "organizationIds",
  "emailVerified",
  "tokenEpoch",
] as const;

/**
 * passport-local-mongoose password and lockout fields. Only the password flows (reset,
 * `setPassword`-gated actions) write them, so RBAC user-model writes through modelRouter, sync,
 * MCP, and the admin panel drop them along with {@link PRIVILEGED_USER_FIELDS}.
 */
export const USER_CREDENTIAL_FIELDS = ["hash", "salt", "attempts", "last"] as const;

const RBAC_USER_WRITE_BLOCKED_FIELDS = [...PRIVILEGED_USER_FIELDS, ...USER_CREDENTIAL_FIELDS];

/**
 * Fields self-service requests (anonymous signup, `PATCH /me`) must never set: the
 * {@link PRIVILEGED_USER_FIELDS} plus the fields that bind an external credential to the row
 * (Better Auth id, GitHub link, OAuth provider), the passport-local-mongoose password and
 * lockout state, and the disabled flag. Only the Better Auth sync, GitHub link, and password
 * flows that own them write these. Kept apart from PRIVILEGED_USER_FIELDS so authorized admin
 * User writes through modelRouter, sync, MCP, and the admin panel can still manage the identity
 * and disabled fields (those writes still drop {@link USER_CREDENTIAL_FIELDS}).
 */
export const SELF_SERVICE_BLOCKED_USER_FIELDS = [
  ...PRIVILEGED_USER_FIELDS,
  "betterAuthId",
  "githubId",
  "githubUsername",
  "githubProfileUrl",
  "githubAvatarUrl",
  "oauthProvider",
  "hash",
  "salt",
  "attempts",
  "last",
  "disabled",
] as const;

const isWriteKeyForAnyField = (key: string, fields: readonly string[]): boolean => {
  return fields.some((field) => isWriteKeyForField(key, field));
};

/**
 * Removes {@link SELF_SERVICE_BLOCKED_USER_FIELDS} from a self-service body, including dotted
 * paths into them (`roles.0`). Fields are dropped rather than rejected so clients that echo a
 * whole user object back still succeed.
 */
export const stripPrivilegedUserFields = (
  body: Record<string, unknown>,
  context: string
): Record<string, unknown> => {
  const sanitized: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (isWriteKeyForAnyField(key, SELF_SERVICE_BLOCKED_USER_FIELDS)) {
      dropped.push(key);
      continue;
    }
    sanitized[key] = value;
  }
  if (dropped.length > 0) {
    logger.warn(`Ignored privileged user fields on ${context}: ${dropped.join(", ")}`);
  }
  return sanitized;
};

const omitPrivilegedFieldsFromObject = (item: unknown, allowAdminWrite: boolean): unknown => {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return item;
  }
  const record = item as Record<string, unknown>;
  // Only the exact `admin` key is an authorized legacy-admin write; `admin.x` is never one.
  const fieldsToDrop = Object.keys(record).filter(
    (key) =>
      isWriteKeyForAnyField(key, RBAC_USER_WRITE_BLOCKED_FIELDS) &&
      !(key === "admin" && allowAdminWrite)
  );
  if (fieldsToDrop.length === 0) {
    return item;
  }
  const next = {...record};
  for (const field of fieldsToDrop) {
    Reflect.deleteProperty(next, field);
  }
  logger.warn(`Ignored privileged User fields on a modelRouter write: ${fieldsToDrop.join(", ")}`);
  return next;
};

/**
 * When RBAC is enabled, authority-bearing User fields must not flow through ordinary mongoose
 * writes on `/users`, sync, or MCP. AdminApp captures role assignments before this runs and
 * explicitly marks authorized legacy-admin writes after its additional checks. The user model is
 * recognized by {@link isRbacUserModelName}.
 */
export const omitUserRolesFromWriteBody = (
  modelName: string,
  accessControl: unknown,
  body: unknown,
  allowAdminWrite = false
): unknown => {
  if (!isRbacUserModelName(modelName, accessControl) || body == null) {
    return body;
  }
  if (Array.isArray(body)) {
    return body.map((item) => omitPrivilegedFieldsFromObject(item, allowAdminWrite));
  }
  return omitPrivilegedFieldsFromObject(body, allowAdminWrite);
};

/** A user document exposing passport-local-mongoose's `setPassword`. */
export interface HasSetPassword {
  _id?: unknown;
  id?: string;
  setPassword: (
    password: string,
    callback?: (error?: unknown) => void
  ) => Promise<unknown> | unknown;
}

/** Upper bound on password length accepted by {@link setPasswordForUser} (D5). */
export const MAX_PASSWORD_LENGTH = 256;

/** Optional audit context for {@link setPasswordForUser} — never includes the password itself. */
export interface SetPasswordAuditContext {
  /** The admin performing the change, when set via an admin-only route. */
  adminId?: unknown;
}

/**
 * Sets a password on a passport-local-mongoose user document, returning a Promise regardless of
 * whether the installed version of `setPassword` is callback- or promise-based. Newer versions
 * return a promise while older ones only invoke the callback; this helper normalizes both and
 * rejects after `timeoutMs` (default 15s) if neither settles. Call `user.save()` afterwards to
 * persist the new hash/salt.
 *
 * Rejects synchronously (before touching `setPassword`) when `password` exceeds
 * {@link MAX_PASSWORD_LENGTH} characters. When `audit.adminId` is provided (an admin-initiated
 * password change), logs a `logger.info` audit line with the admin id, target user id, and
 * timestamp — NEVER the password itself.
 */
export const setPasswordForUser = async (
  user: HasSetPassword,
  password: string,
  timeoutMs = 15_000,
  audit?: SetPasswordAuditContext
): Promise<void> => {
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new APIError({
      status: 400,
      title: `Password must be at most ${MAX_PASSWORD_LENGTH} characters`,
    });
  }
  if (audit?.adminId !== undefined) {
    const targetUserId = user._id ?? user.id ?? "unknown";
    logger.info(
      `[auth] Admin ${String(audit.adminId)} set password for user ${String(targetUserId)} ` +
        `at ${DateTime.now().toISO()}`
    );
  }
  await new Promise<void>((resolve, reject) => {
    let isSettled = false;
    const timeout = setTimeout(() => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      reject(new Error("Timed out while setting password"));
    }, timeoutMs);

    const resolveOnce = (): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeout);
      resolve();
    };

    const rejectOnce = (error: unknown): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeout);
      reject(error);
    };

    try {
      const maybePromise = user.setPassword(password, (error?: unknown) => {
        if (error) {
          rejectOnce(error);
          return;
        }
        resolveOnce();
      });

      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        (maybePromise as Promise<unknown>).then(resolveOnce).catch(rejectOnce);
      }
    } catch (error) {
      rejectOnce(error);
    }
  });
};

/**
 * Whether an account has been disabled (`isDisabledPlugin`). Disabled users must not
 * authenticate or receive new tokens on any path.
 * @internal
 */
export const isUserDisabled = (user: unknown): boolean =>
  (user as {disabled?: boolean} | null | undefined)?.disabled === true;
