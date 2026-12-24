import {randomUUID} from "node:crypto";
import express from "express";
import jwt, {type JwtPayload} from "jsonwebtoken";
import {DateTime} from "luxon";
import type {Model, ObjectId, Query} from "mongoose";
import ms, {type StringValue} from "ms";
import passport from "passport";
import {Strategy as AnonymousStrategy} from "passport-anonymous";
import {
  type JwtFromRequestFunction,
  Strategy as JwtStrategy,
  type StrategyOptions,
} from "passport-jwt";
import {Strategy as LocalStrategy} from "passport-local";
import type {OpenApiMiddleware} from "./api";
import {addAuthRecoveryRoutes, sendEmailChangedNotice, sendVerificationEmail} from "./authRecovery";
import {AuthToken} from "./authTokens";
import {APIError, apiErrorMiddleware, errorMessage} from "./errors";
import type {AuthOptions, BetterAuthPasswordCheck} from "./expressServer";
import {logger} from "./logger";
import {createOpenApiBuilder, type OpenApiSchemaProperty} from "./openApiBuilder";
import {getOpenApiSpecForModel} from "./populate";
import {isJwtCredentialExchangePath} from "./rateLimit/policies";
import {isRbacUserModelName, isWriteKeyForField} from "./rbac/userWriteGuards";
import {
  getCurrentRequestContext,
  getSessionIdFromJwtPayload,
  type JwtSessionPayload,
  setRequestContext,
  updateRequestContextFromRequest,
} from "./requestContext";
import type {SecureDefaultsReporter} from "./secureDefaults";
import {filterSelfServiceBody} from "./selfServiceUserFields";

export interface User {
  _id: ObjectId | string;
  id: string;
  // Whether the user should be treated as an admin or not.
  // Admins can have extra abilities in permissions declarations
  admin: boolean;
  /**
   * We support anonymous users, which do not yet have login information.
   * This can be helpful for pre-signup users.
   */
  isAnonymous?: boolean;
  /** Login identifier; present on passport-local and Better Auth app users. */
  email?: string;
  /** Incremented on password reset so outstanding refresh tokens fail. */
  tokenEpoch?: number;
  /** Set by emailVerificationPlugin; login may require this when requireEmailVerification is on. */
  emailVerified?: boolean;
}

/**
 * Any Mongoose model of an app user document (`_id`, `admin`, optional `email`). Plain
 * models and `passport-local-mongoose` models both satisfy it; only the legacy Passport
 * helpers need `PassportUserModel`.
 */
// noExplicitAny: Mongoose model generics are invariant; an app's own document, statics and methods types must all be accepted
// biome-ignore lint/suspicious/noExplicitAny: Mongoose model generics are invariant; an app's own document, statics and methods types must all be accepted
export type TerrenoUserModel = Model<any>;

export interface PassportUserModel extends TerrenoUserModel {
  createAnonymousUser?: (id?: string) => Promise<User>;
  // Receives only the public profile fields accepted during signup.
  postCreate?: (body: Record<string, unknown>) => Promise<void>;

  // Provided by passport-local-mongoose:
  createStrategy(): passport.Strategy;
  serializeUser(): (user: User, cb: (err: unknown, id?: unknown) => void) => void;
  deserializeUser(): (username: string, cb: (err: unknown, user?: User | null) => void) => void;
  findByUsername(
    username: string,
    findOpts: boolean | {selectHashSaltFields?: boolean}
  ): Query<User | null, User>;
}

/** @deprecated Use `PassportUserModel` (Passport helpers) or `TerrenoUserModel` (any app user model). */
export type UserModel = PassportUserModel;

export interface GenerateTokensOptions {
  sessionId?: string;
}

// Apps that ran `setupAuth` have Passport strategies registered. Passport's registry is
// process-wide, so the decision to call it is made per Express app.
const passportApps = new WeakSet<object>();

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
  "isAdmin",
  "isStaff",
  "isSuperuser",
  "permissions",
  "role",
  "roles",
  "organizationIds",
  "emailVerified",
  "tokenEpoch",
] as const;

/**
 * passport-local-mongoose password and lockout fields. Only the password flows (reset,
 * `setPassword`-gated actions) write them, so user-model writes through modelRouter, sync,
 * MCP, and the admin panel drop them along with {@link PRIVILEGED_USER_FIELDS}.
 */
export const USER_CREDENTIAL_FIELDS = ["hash", "salt", "attempts", "last"] as const;

const ACCOUNT_WRITE_BLOCKED_FIELDS = [...PRIVILEGED_USER_FIELDS, ...USER_CREDENTIAL_FIELDS];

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

// Password keys clients send to a profile update; PATCH /me rejects them rather than ignore them.
const PROFILE_PASSWORD_FIELDS = ["password", "newPassword"] as const;

const isEmailUpdateChangingMailbox = (currentEmail: unknown, nextEmail: unknown): boolean => {
  if (typeof currentEmail !== "string" || typeof nextEmail !== "string") {
    return false;
  }
  return currentEmail.trim().toLowerCase() !== nextEmail.trim().toLowerCase();
};

// The body field PATCH /me reads to confirm an email change. It is never written to the user.
const CURRENT_PASSWORD_FIELD = "currentPassword";

// passport-local-mongoose errors that mean the user has no passport password to check.
const NO_PASSPORT_PASSWORD_ERRORS = new Set(["IncorrectUsernameError", "NoSaltValueStoredError"]);

// passport-local-mongoose lockout errors (`limitAttempts`), reported to the user as they are.
const LOCKOUT_ERRORS = new Set(["AttemptTooSoonError", "TooManyAttemptsError"]);

interface PassportAuthenticateResult {
  error?: {message?: string; name?: string};
  user?: unknown;
}

interface CurrentPasswordCheck {
  message?: string;
  status: BetterAuthPasswordCheck;
}

/**
 * Confirm `password` is the user's current password: first against the passport-local-mongoose
 * hash (which counts a wrong attempt toward its lockout when `limitAttempts` is on), then, for a
 * user with no passport password, against the Better Auth credential when Better Auth is wired.
 */
const checkCurrentPassword = async (
  doc: User,
  password: string,
  authOptions: AuthOptions | undefined
): Promise<CurrentPasswordCheck> => {
  const authenticate = (doc as unknown as {authenticate?: (password: string) => unknown})
    .authenticate;
  if (typeof authenticate === "function") {
    const result = (await authenticate.call(doc, password)) as PassportAuthenticateResult;
    if (result?.user) {
      return {status: "verified"};
    }
    const errorName = result?.error?.name ?? "";
    if (!NO_PASSPORT_PASSWORD_ERRORS.has(errorName)) {
      // Pass the lockout message through so the user knows why a right password fails.
      const message = LOCKOUT_ERRORS.has(errorName) ? result?.error?.message : undefined;
      return {message, status: "wrong"};
    }
  }
  if (authOptions?.verifyBetterAuthPassword) {
    return {status: await authOptions.verifyBetterAuthPassword(doc, password)};
  }
  return {status: "no-password"};
};

/** Applies the same protected paths to ordinary account writes and admin bulk edits. */
export const isProtectedAccountWriteKey = (key: string): boolean =>
  isWriteKeyForAnyField(key, ACCOUNT_WRITE_BLOCKED_FIELDS);

const omitPrivilegedFieldsFromObject = (
  item: unknown,
  allowAdminWrite: boolean,
  blocked: readonly string[]
): unknown => {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return item;
  }
  const record = item as Record<string, unknown>;
  // Only the exact `admin` key is an authorized legacy-admin write; `admin.x` is never one.
  const fieldsToDrop = Object.keys(record).filter(
    (key) => isWriteKeyForAnyField(key, blocked) && !(key === "admin" && allowAdminWrite)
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

// Track model identity per connection, including apps that use only Better Auth.
const accountModels = new WeakSet<object>();
export const registerAccountModel = (model: object): void => {
  accountModels.add(model);
};

/** Shared by generic writes and AdminApp's direct bulk updates. */
export const isAccountModel = (model: {modelName: string}, accessControl?: unknown): boolean =>
  accountModels.has(model) ||
  model.modelName === "User" ||
  isRbacUserModelName(model.modelName, accessControl);

/**
 * Authority-bearing User fields must not flow through ordinary mongoose
 * writes on `/users`, sync, or MCP. AdminApp captures role assignments before this runs and
 * explicitly marks authorized legacy-admin writes after its additional checks. The user model is
 * recognized by registration, the conventional User name or the RBAC configuration.
 */
export const omitUserRolesFromWriteBody = (
  modelName: string,
  accessControl: unknown,
  body: unknown,
  allowAdminWrite = false,
  context?: {model: {modelName: string}; actor?: User; update?: boolean}
): unknown => {
  const model = context?.model;
  if (
    body == null ||
    !(isAccountModel({modelName}, accessControl) || (model && isAccountModel(model, accessControl)))
  ) {
    return body;
  }
  // Without RBAC's identity permission, keep identity changes on dedicated auth flows.
  let blocked: readonly string[] = ACCOUNT_WRITE_BLOCKED_FIELDS;
  const isRbacUser = [modelName, model?.modelName ?? modelName].some((name) =>
    isRbacUserModelName(name, accessControl)
  );
  if (!isRbacUser && !context?.actor?.admin) {
    blocked = context?.update
      ? [...SELF_SERVICE_BLOCKED_USER_FIELDS, "email"]
      : SELF_SERVICE_BLOCKED_USER_FIELDS;
  }
  const sanitize = (item: unknown): unknown =>
    omitPrivilegedFieldsFromObject(item, allowAdminWrite, blocked);
  return Array.isArray(body) ? body.map(sanitize) : sanitize(body);
};

/** Explicit values override Mongoose defaults on first registration only. */
export const signupAccessDefaults = (model: TerrenoUserModel): Record<string, unknown> => {
  const defaults: Record<string, unknown> = {admin: false};
  for (const field of ["isAdmin", "isStaff", "isSuperuser", "emailVerified"]) {
    if (model.schema?.path(field)) {
      defaults[field] = false;
    }
  }
  if (model.schema?.path("role")) {
    defaults.role = null;
  }
  for (const field of ["roles", "organizationIds", "permissions"]) {
    const path = model.schema?.path(field);
    if (path) {
      defaults[field] = path.instance === "Array" ? [] : {};
    }
  }
  return defaults;
};

export const signupUser = async (
  userModel: UserModel,
  email: string,
  password: string,
  body?: Record<string, unknown>,
  selfService?: {reporter?: SecureDefaultsReporter; writableFields?: readonly string[]}
) => {
  if (typeof email !== "string" || typeof password !== "string") {
    throw new APIError({status: 400, title: "Invalid signup credentials"});
  }
  // Strip email and password from the body. They can cause mongoose to throw an error if strict is
  // set.
  const {email: _email, password: _password, ...rawBody} = body ?? {};
  const bodyRest = filterSelfServiceBody({
    body: stripPrivilegedUserFields(rawBody, "signup"),
    configured: selfService?.writableFields,
    reporter: selfService?.reporter,
    route: "POST /auth/signup",
  });

  try {
    const registrableModel = userModel as UserModel & {
      register(
        user: Record<string, unknown>,
        password: string
      ): Promise<
        User & {
          postCreate?: (body: Record<string, unknown>) => Promise<void>;
          save: () => Promise<unknown>;
        }
      >;
    };
    const user = await registrableModel.register(
      {email, ...bodyRest, ...signupAccessDefaults(userModel)},
      password
    );

    if (user.postCreate) {
      try {
        await user.postCreate(bodyRest);
      } catch (error: unknown) {
        logger.error(`Error in user.postCreate: ${error}`);
        throw error;
      }
    }
    await user.save();
    return user;
  } catch (error: unknown) {
    const message = errorMessage(error);
    throw new APIError({title: message});
  }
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
 * Returns the duration when `ms` can parse it, otherwise logs and returns undefined so the caller
 * keeps its default. Signing a token with an unparseable duration throws instead.
 */
const validateDuration = (envName: string, value: string): StringValue | undefined => {
  if (ms(value as StringValue) === undefined) {
    logger.error(`${envName} is not a valid duration: "${value}". Using the default instead.`);
    return undefined;
  }
  return value as StringValue;
};

/**
 * Generates both an access token (JWT) and a refresh token for a given user.
 *
 * This function:
 * - Signs the user's `_id` into a short-lived JWT (`token`)
 *   and a long-lived refresh token (`refreshToken`).
 * - Supports custom expiration logic
 *   and payload customization via `AuthOptions`.
 * - Reads token secrets, issuer,
 *   and default expirations from environment variables.
 * - Returns `{ token, refreshToken }`,
 *   or `{ token: null, refreshToken: null }` if the user is missing.
 *
 * It is exported to allow external implementations (such as OAuth integrations or other
 * authentication providers) to reuse and customize the same token generation logic.
 * This ensures consistent and secure token issuance across different authentication flows.
 */
export const generateTokens = async (
  user: unknown,
  authOptions?: AuthOptions,
  options: GenerateTokensOptions = {}
) => {
  const tokenSecretOrKey = process.env.TOKEN_SECRET;
  if (!tokenSecretOrKey) {
    throw new APIError({status: 500, title: "TOKEN_SECRET must be set in env."});
  }
  const tokenUser = user as {_id?: ObjectId | string} | null | undefined;
  if (!tokenUser?._id) {
    logger.warn("No user found for token generation");
    return {refreshToken: null, token: null};
  }
  const sessionId = options.sessionId ?? randomUUID();
  const authUser = user as User;
  let payload: Record<string, unknown> = {
    id: String(tokenUser._id),
    sid: sessionId,
    te: authUser.tokenEpoch ?? 0,
  };
  if (authOptions?.generateJWTPayload) {
    payload = {...authOptions.generateJWTPayload(authUser), ...payload};
  }
  const tokenOptions: jwt.SignOptions = {
    expiresIn: "15m",
  };
  if (authOptions?.generateTokenExpiration) {
    tokenOptions.expiresIn = authOptions.generateTokenExpiration(authUser);
  } else if (process.env.TOKEN_EXPIRES_IN) {
    const expiresIn = validateDuration("TOKEN_EXPIRES_IN", process.env.TOKEN_EXPIRES_IN);
    if (expiresIn) {
      tokenOptions.expiresIn = expiresIn;
    }
  }
  if (process.env.TOKEN_ISSUER) {
    tokenOptions.issuer = process.env.TOKEN_ISSUER;
  }

  const token = jwt.sign(payload, tokenSecretOrKey, tokenOptions);
  const refreshTokenSecretOrKey = process.env.REFRESH_TOKEN_SECRET;
  let refreshToken: string | undefined;
  if (refreshTokenSecretOrKey) {
    const refreshTokenOptions: jwt.SignOptions = {
      expiresIn: "30d",
    };
    if (authOptions?.generateRefreshTokenExpiration) {
      refreshTokenOptions.expiresIn = authOptions.generateRefreshTokenExpiration(authUser);
    } else if (process.env.REFRESH_TOKEN_EXPIRES_IN) {
      const expiresIn = validateDuration(
        "REFRESH_TOKEN_EXPIRES_IN",
        process.env.REFRESH_TOKEN_EXPIRES_IN
      );
      if (expiresIn) {
        refreshTokenOptions.expiresIn = expiresIn;
      }
    }
    refreshToken = jwt.sign(payload, refreshTokenSecretOrKey, refreshTokenOptions);
  } else {
    logger.info("REFRESH_TOKEN_SECRET not set so refresh tokens will not be issued");
  }
  return {refreshToken, sessionId, token};
};

/**
 * Whether an account has been disabled (`isDisabledPlugin`). Disabled users must not
 * authenticate or receive new tokens on any path.
 * @internal
 */
export const isUserDisabled = (user: unknown): boolean =>
  (user as {disabled?: boolean} | null | undefined)?.disabled === true;

export const setupAuth = (
  app: express.Application,
  userModel: UserModel,
  authOptions?: AuthOptions,
  setupOptions: {skipUrlencodedParser?: boolean} = {}
): void => {
  if (!userModel.createStrategy) {
    throw new APIError({status: 500, title: "setupAuth userModel must have .createStrategy()"});
  }
  passportApps.add(app);
  registerAccountModel(userModel);

  passport.use(new AnonymousStrategy());
  passport.use(userModel.createStrategy());
  passport.use(
    "signup",
    new LocalStrategy(
      {
        passReqToCallback: true,
        passwordField: "password",
        usernameField: "email",
      },
      async (req, email, password, done) => {
        try {
          done(
            undefined,
            await signupUser(userModel, email, password, req.body, {
              reporter: app.locals.secureDefaults as SecureDefaultsReporter | undefined,
              writableFields:
                authOptions?.signupWritableFields ?? authOptions?.profileWritableFields,
            })
          );
        } catch (error) {
          return done(error);
        }
      }
    ) as passport.Strategy
  );

  // Only the jwt cookie or the Bearer scheme carries an access JWT. Other schemes (such as
  // "Secret") skip decodeJWTMiddleware, so passport must not read a JWT out of them either.
  const customTokenExtractor: JwtFromRequestFunction = (req) => {
    if (req?.cookies?.jwt) {
      return req.cookies.jwt;
    }
    const [scheme, value] = (req?.headers?.authorization ?? "").split(" ");
    if (scheme?.toLowerCase() === "bearer" && value) {
      return value;
    }
    return null;
  };

  if (process.env.TOKEN_SECRET) {
    if (process.env.NODE_ENV !== "test") {
      logger.debug("Setting up JWT Authentication");
    }

    const secretOrKey = process.env.TOKEN_SECRET;
    const jwtOpts: StrategyOptions = {
      issuer: process.env.TOKEN_ISSUER,
      jwtFromRequest: customTokenExtractor,
      secretOrKey,
    };
    passport.use(
      "jwt",
      new JwtStrategy(jwtOpts, async (jwtPayload: JwtPayload, done) => {
        let user: User | null = null;
        if (!jwtPayload) {
          return done(null, false);
        }
        try {
          user = await userModel.findById(jwtPayload.id);
        } catch (error) {
          logger.warn(`[jwt] Error finding user from id: ${error}`);
          return done(error, false);
        }
        if (user) {
          if (isUserDisabled(user)) {
            logger.warn(`[jwt] User ${user.id} is disabled`);
            return done(null, false);
          }
          return done(null, user);
        }
        if (userModel.createAnonymousUser) {
          logger.info("[jwt] Creating anonymous user");
          user = await userModel.createAnonymousUser();
          return done(null, user);
        }
        logger.info("[jwt] No user found from token");
        return done(null, false);
      }) as passport.Strategy
    );
  }

  // Adds req.user to the request. This may wind up duplicating requests with passport,
  // but passport doesn't give us req.user early enough.
  const decodeJWTMiddleware = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (!process.env.TOKEN_SECRET) {
      return next();
    }

    // Login, signup, and refresh exchange credentials. A stale access JWT in
    // Authorization / the jwt cookie must not 401 before those handlers run.
    if (isJwtCredentialExchangePath(req)) {
      return next();
    }

    // Allow requests with a "Secret" prefix to pass through since this is a string value,
    // not a jwt that needs to be decoded
    if (req?.headers?.authorization?.split(" ")[0] === "Secret") {
      return next();
    }

    const token = customTokenExtractor(req);

    // For some reason, our app will happily put null into the authorization header when logging
    // out then back in.
    if (!token || token === "null" || token === "undefined") {
      return next();
    }

    let decoded: jwt.JwtPayload | undefined;

    try {
      decoded = jwt.verify(token, process.env.TOKEN_SECRET, {
        issuer: process.env.TOKEN_ISSUER,
      }) as jwt.JwtPayload;
    } catch (error: unknown) {
      // A bearer token that is not a JWT at all (e.g. a Better Auth opaque session
      // token) is not ours to reject — fall through so a later auth layer (Better
      // Auth session middleware) or the route's own permissions can handle it.
      // Detect this by decoding the token's header/payload structure (D1) rather
      // than counting dot-delimited segments: an opaque token can coincidentally
      // contain exactly two dots, and a malformed-but-JWT-shaped string can fail
      // this same check for the wrong reason — `jwt.decode` parses the actual
      // base64url JSON structure of each segment, which dot-counting cannot.
      // Genuine JWTs that fail verification (malformed/expired) still return 401 so the
      // client's token-refresh flow is preserved.
      if (jwt.decode(token, {complete: true}) === null) {
        return next();
      }
      const userText = req.user?._id ? ` for user ${req.user._id} ` : "";
      const expiredAt =
        error && typeof error === "object" && "expiredAt" in error
          ? (error as {expiredAt?: unknown}).expiredAt
          : undefined;
      const message = errorMessage(error);
      const details = `[jwt] Error decoding token${userText}: ${error}, expired at ${expiredAt}, current time: ${DateTime.now().toMillis()}`;
      logger.debug(details);
      return res.status(401).json({details, message});
    }
    if (decoded?.id) {
      const sessionId = getSessionIdFromJwtPayload(decoded as JwtSessionPayload);
      req.authTokenPayload = decoded as JwtSessionPayload;
      if (sessionId) {
        req.sessionId = sessionId;
        setRequestContext({sessionId});
      }
      try {
        const user = await userModel.findById(decoded.id);
        req.user = user as unknown as express.Request["user"];
        updateRequestContextFromRequest(req, res);
        if (req.user?.disabled) {
          logger.warn(`[jwt] User ${req.user.id} is disabled`);
          return res.status(401).json({status: 401, title: "User is disabled"});
        }
      } catch (error) {
        logger.warn(`[jwt] Error finding user from id: ${error}`);
      }
    }
    return next();
  };
  app.use(decodeJWTMiddleware);
  // TerrenoApp mounts its own urlencoded parser after the rate limiter.
  if (setupOptions.skipUrlencodedParser) {
    return;
  }
  // express 5's urlencoded() handler type doesn't match RequestHandler directly
  app.use(express.urlencoded({extended: false}) as unknown as express.RequestHandler);
};

/** Legacy signup is closed unless the app opts in. An explicit SIGNUP_DISABLED takes precedence. */
export const isLegacySignupEnabled = (authOptions?: AuthOptions): boolean =>
  process.env.SIGNUP_DISABLED === "false" ||
  (process.env.SIGNUP_DISABLED === undefined && authOptions?.allowSignup === true);

export const addAuthRoutes = (
  app: express.Application,
  userModel: UserModel,
  authOptions?: AuthOptions,
  openApi?: OpenApiMiddleware,
  signupEnabled = isLegacySignupEnabled(authOptions)
): void => {
  const router = express.Router();
  router.post("/login", async (req, res, next) => {
    passport.authenticate(
      "local",
      {session: false},
      async (
        err: Error | null,
        user: (User & {type?: string}) | false | null,
        info: {message?: string} | undefined
      ) => {
        if (err) {
          logger.error(`Error logging in: ${err}`);
          return next(err);
        }
        if (!user) {
          logger.warn(`Invalid login: ${info}`);
          return res.status(401).json({message: info?.message});
        }
        if (isUserDisabled(user)) {
          logger.warn(`[auth] Refusing login for disabled user ${user._id}`);
          return next(new APIError({status: 401, title: "User is disabled"}));
        }
        if (authOptions?.requireEmailVerification && user.emailVerified !== true) {
          return next(
            new APIError({
              code: "email-not-verified",
              status: 403,
              title: "Email is not verified",
            })
          );
        }
        if (process.env.NODE_ENV !== "test") {
          logger.info(`User logged in: ${user._id}, type: ${user.type || "N/A"}`);
        }
        const tokens = await generateTokens(user, authOptions);
        if (tokens.sessionId) {
          setRequestContext({sessionId: tokens.sessionId, userId: String(user._id)});
          res.setHeader("X-Session-ID", tokens.sessionId);
        }
        return res.json({
          data: {refreshToken: tokens.refreshToken, token: tokens.token, userId: user?._id},
        });
      }
    )(req, res, next);
  });

  router.post("/refresh_token", async (req, res) => {
    if (!req.body.refreshToken) {
      logger.error(
        `No refresh token provided, must provide refreshToken in body, user id: ${req.user?.id}`
      );
      return res
        .status(401)
        .json({message: "No refresh token provided, must provide refreshToken in body"});
    }
    if (!process.env.REFRESH_TOKEN_SECRET) {
      logger.error(`No REFRESH_TOKEN_SECRET set, cannot refresh token, user id: ${req.user?.id}`);
      return res.status(401).json({message: "No REFRESH_TOKEN_SECRET set, cannot refresh token"});
    }
    const refreshTokenSecretOrKey = process.env.REFRESH_TOKEN_SECRET;
    let decoded: JwtPayload;
    try {
      decoded = jwt.verify(req.body.refreshToken, refreshTokenSecretOrKey) as JwtPayload;
    } catch (error: unknown) {
      logger.error(`Error refreshing token for user ${req.user?.id}: ${error}`);
      const message = errorMessage(error);
      return res.status(401).json({message});
    }
    if (decoded?.id) {
      const user = await userModel.findById(decoded.id);
      const tokenEpoch = typeof decoded.te === "number" ? decoded.te : 0;
      const userEpoch = (user as User | null)?.tokenEpoch ?? 0;
      if (!user || tokenEpoch !== userEpoch || isUserDisabled(user)) {
        logger.error(`Invalid refresh token, user id: ${req.user?.id}`);
        return res.status(401).json({message: "Invalid refresh token"});
      }
      const sessionId = getSessionIdFromJwtPayload(decoded as JwtSessionPayload);
      const tokens = await generateTokens(user, authOptions, {sessionId});
      if (tokens.sessionId) {
        setRequestContext({
          sessionId: tokens.sessionId,
          userId: user?._id ? String(user._id) : undefined,
        });
        res.setHeader("X-Session-ID", tokens.sessionId);
      }
      logger.debug(`Refreshed token for ${user?.id}`);
      return res.json({data: {refreshToken: tokens.refreshToken, token: tokens.token}});
    }
    logger.error(`Invalid refresh token, user id: ${req.user?.id}`);
    return res.status(401).json({message: "Invalid refresh token"});
  });

  if (signupEnabled) {
    router.post(
      "/signup",
      // Custom callback instead of `failWithError` — passport's internal
      // AuthenticationError is unusable in strict-mode bundles (see
      // authenticateMiddleware). Strategy errors (e.g. duplicate email) pass
      // through unchanged; a bare failure (missing credentials) is a 400.
      (req: express.Request, res: express.Response, next: express.NextFunction) => {
        passport.authenticate(
          "signup",
          {session: false},
          (err: Error | null, user: NonNullable<express.Request["user"]> | false | null) => {
            if (err) {
              return next(err);
            }
            if (!user) {
              return next(new APIError({status: 400, title: "Missing credentials"}));
            }
            req.user = user;
            return next();
          }
        )(req, res, next);
      },
      async (req: express.Request, res: express.Response) => {
        if (req.user && authOptions?.emailVerification !== false) {
          try {
            await sendVerificationEmail(req.user, authOptions);
          } catch (error: unknown) {
            logger.error("[auth] Failed to send verification mail after signup", {error});
          }
        }
        const tokens = await generateTokens(req.user, authOptions);
        if (tokens.sessionId) {
          setRequestContext({
            sessionId: tokens.sessionId,
            userId: req.user?._id ? String(req.user._id) : undefined,
          });
          res.setHeader("X-Session-ID", tokens.sessionId);
        }
        return res.json({
          data: {refreshToken: tokens.refreshToken, token: tokens.token, userId: req.user?._id},
        });
      }
    );
  }
  app.set("etag", false);
  app.use("/auth", router);
  addAuthRecoveryRoutes(app, userModel, authOptions, openApi);
};

/** Fields `PATCH /auth/me` cannot meaningfully set: identity and server-managed timestamps. */
const ME_PATCH_EXCLUDED_FIELDS = ["_id", "id", "__v", "created", "updated", "deleted"];

/**
 * OpenAPI properties of the app's user model as `/auth/me` returns them. Paths with
 * `select: false` (passport-local-mongoose `hash` and `salt`) are never loaded by `findById`,
 * so they are left out of the documented shape.
 */
const getMeUserOpenApiSpec = (
  userModel: TerrenoUserModel
): {properties: Record<string, OpenApiSchemaProperty>; required: string[]} => {
  const {properties, required} = getOpenApiSpecForModel(userModel);
  const visible: Record<string, OpenApiSchemaProperty> = {};
  for (const [key, value] of Object.entries(properties)) {
    const schemaPath = userModel.schema.path(key) as {options?: {select?: unknown}} | undefined;
    if (schemaPath?.options?.select === false) {
      continue;
    }
    visible[key] = value as OpenApiSchemaProperty;
  }
  return {properties: visible, required: required.filter((field) => field in visible)};
};

const buildMeOpenApi = ({
  accessControl,
  openApi,
  userModel,
}: {
  accessControl?: import("./rbac/types").AnyTerrenoAccess;
  openApi?: OpenApiMiddleware;
  userModel: TerrenoUserModel;
}): {get: express.RequestHandler; patch: express.RequestHandler} => {
  const noop: express.RequestHandler = (_req, _res, next) => next();
  if (!openApi?.path) {
    return {get: noop, patch: noop};
  }
  const user = getMeUserOpenApiSpec(userModel);
  const idProperty: OpenApiSchemaProperty = {
    description: "The user's id, the same value as _id",
    type: "string",
  };
  const userRequired = Array.from(new Set([...user.required, "_id", "id"]));
  const meUser: OpenApiSchemaProperty = {
    properties: {
      ...user.properties,
      id: idProperty,
      ...(accessControl
        ? {
            permissions: {
              additionalProperties: {items: {type: "string"}, type: "array"},
              description: "RBAC permissions resolved for the user, keyed by resource",
              type: "object",
            },
            roles: {
              description: "RBAC role names assigned to the user",
              items: {type: "string"},
              type: "array",
            },
          }
        : {}),
    },
    required: accessControl ? [...userRequired, "permissions", "roles"] : userRequired,
    type: "object",
  };
  const patchedUser: OpenApiSchemaProperty = {
    properties: {...user.properties, id: idProperty},
    required: userRequired,
    type: "object",
  };
  const patchBody: Record<string, OpenApiSchemaProperty> = {};
  for (const [key, value] of Object.entries(user.properties)) {
    if (
      ME_PATCH_EXCLUDED_FIELDS.includes(key) ||
      (PRIVILEGED_USER_FIELDS as readonly string[]).includes(key)
    ) {
      continue;
    }
    patchBody[key] = value;
  }
  patchBody[CURRENT_PASSWORD_FIELD] = {
    description: "The current password; required to change the email. It is never stored.",
    type: "string",
  };

  // Documentation only: request validation stays off so the handlers behave as before.
  return {
    get: createOpenApiBuilder({openApi})
      .withTags(["auth"])
      .withSummary("Get the current user")
      .withResponse(200, {data: meUser}, {required: ["data"]})
      .withValidation({enabled: false})
      .build(),
    patch: createOpenApiBuilder({openApi})
      .withTags(["auth"])
      .withSummary("Update the current user")
      .withDescription(
        "Partial update of the current user. Privileged fields (admin, isAdmin, roles, organizationIds, emailVerified, tokenEpoch) are ignored."
      )
      .withRequestBody(patchBody)
      .withResponse(200, {data: patchedUser}, {required: ["data"]})
      .withValidation({enabled: false})
      .build(),
  };
};

export const addMeRoutes = (
  app: express.Application,
  userModel: TerrenoUserModel,
  authOptions?: AuthOptions,
  accessControl?: import("./rbac/types").AnyTerrenoAccess,
  openApi?: OpenApiMiddleware
): void => {
  const router = express.Router();
  const meOpenApi = buildMeOpenApi({accessControl, openApi, userModel});
  router.get("/me", authenticateMiddleware(), meOpenApi.get, async (req, res) => {
    if (!req.user?.id) {
      logger.debug("Not user found for /me");
      return res.sendStatus(401);
    }
    const data = await userModel.findById(req.user.id);
    if (!data) {
      logger.debug("Not user data found for /me");
      return res.sendStatus(404);
    }
    const dataObject = data.toObject() as unknown as Record<string, unknown>;
    dataObject.id = data._id;
    if (accessControl) {
      const withRoles = data as unknown as {roles?: string[]};
      dataObject.roles = withRoles.roles ?? [];
      dataObject.permissions = await accessControl.getPermissions({
        user: data as unknown as User,
      });
    }
    return res.json({data: dataObject});
  });

  router.patch("/me", authenticateMiddleware(), meOpenApi.patch, async (req, res) => {
    if (!req.user?.id) {
      return res.sendStatus(401);
    }
    const doc = await userModel.findById(req.user.id);
    if (!doc) {
      return res.sendStatus(404);
    }
    // TODO support limited updates for profile.
    // try {
    //   body = transform(req.body, "update", req.user);
    // } catch (e) {
    //   return res.status(403).send({message: (e as Error).message});
    // }
    const body = (req.body ?? {}) as Record<string, unknown>;
    // `password` is not a schema path, so assigning it would save nothing and still answer 200.
    if (PROFILE_PASSWORD_FIELDS.some((field) => field in body)) {
      return res.status(400).send({
        message:
          "PATCH /auth/me does not change passwords. Use the password reset flow or Better Auth change-password.",
      });
    }
    const {[CURRENT_PASSWORD_FIELD]: currentPassword, ...profileBody} = body;
    const previousEmail = doc.email;
    try {
      const update = filterSelfServiceBody({
        body: stripPrivilegedUserFields(profileBody, "PATCH /auth/me"),
        configured: authOptions?.profileWritableFields,
        reporter: app.locals.secureDefaults as SecureDefaultsReporter | undefined,
        route: "PATCH /auth/me",
      });
      const isMailboxChange = isEmailUpdateChangingMailbox(doc.email, update.email);
      if (isMailboxChange) {
        // A stolen session must not be able to move the recovery address, so changing the
        // mailbox needs the current password.
        if (typeof currentPassword !== "string" || currentPassword.length === 0) {
          return res.status(403).send({
            message: "Enter your current password to change your email.",
          });
        }
        const check = await checkCurrentPassword(doc, currentPassword, authOptions);
        if (check.status === "no-password") {
          return res.status(400).send({
            message:
              "Set a password on your account before changing your email. Use the password reset flow to set one.",
          });
        }
        if (check.status === "wrong") {
          logger.warn(`[auth] Rejected email change for user ${String(doc._id)}: wrong password`);
          return res.status(403).send({
            message: check.message ?? "The current password is incorrect.",
          });
        }
      }
      Object.assign(doc, update);
      if (isMailboxChange) {
        await AuthToken.invalidateUnusedFor({_id: String(doc._id)}, "passwordReset");
        if (userModel.schema.path("emailVerified") !== undefined) {
          doc.emailVerified = false;
          await AuthToken.invalidateUnusedFor({_id: String(doc._id)}, "emailVerification");
        }
      }
      await doc.save();
      if (isMailboxChange && typeof previousEmail === "string" && typeof doc.email === "string") {
        await sendEmailChangedNotice({authOptions, newEmail: doc.email, previousEmail});
      }

      const dataObject = doc.toObject() as unknown as Record<string, unknown>;
      dataObject.id = doc._id;
      return res.json({data: dataObject});
    } catch (error: unknown) {
      const message = errorMessage(error);
      return res.status(403).send({message});
    }
  });

  app.set("etag", false);
  app.use("/auth", router);
  app.use(apiErrorMiddleware);
};
