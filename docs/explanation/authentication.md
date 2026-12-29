# Authentication Architecture

Understanding how authentication works in @terreno/api — Better Auth sessions for new apps, with JWT/Passport documented for legacy consumers.

## Overview

**Better Auth is the default path** for new Terreno apps. It provides session-based authentication with MongoDB storage, built-in social OAuth (Google, GitHub, Apple), and clean integration with `@terreno/syncdb` (`betterAuthAdapter`, `RealtimeApp` socket sessions).

Set `AUTH_PROVIDER=better-auth` and register `BetterAuthApp` on the server. On the client, use `createBetterAuthClient` and `SessionProvider` / `useSession()` from `@terreno/syncdb/auth` for session state (React context, no Redux), then wire `betterAuthAdapter` into `createSyncDb` and the API client.

**JWT/Passport (legacy)** remains supported through the current major release line for existing deployments. It uses stateless tokens, Passport strategies (email/password, GitHub OAuth, anonymous), and client-side token refresh via `jwtAuthAdapter` from `@terreno/syncdb/auth`. New projects should not start on JWT unless they have a specific requirement (custom token contracts, non-cookie clients, or a phased migration).

Both systems can run in parallel during migration (`AUTH_PROVIDER` selects the primary path; legacy JWT routes stay available).

**MCP service tokens** are a third, opt-in credential. They authenticate the consumer app's `POST /mcp` only. They are not Better Auth sessions, not JWTs, and not a REST personal-access-token. Enable them with `mcpServiceTokens` on `TerrenoApp`. Operator steps: [Connect an MCP client with a service token](../how-to/connect-mcp-service-token.md). **MCP OAuth access tokens** are the fourth, for remote clients that need an OAuth flow; enable them with `mcpOAuth` ([Enable MCP OAuth](../how-to/enable-mcp-oauth.md)).

## When to choose which

| Choose Better Auth | Stay on JWT (legacy) |
|--------------------|----------------------|
| New app or greenfield screen | Existing production JWT deployment |
| Social login (Google, GitHub, Apple) | Custom JWT payload requirements |
| `@terreno/syncdb` local-first data | Non-cookie API clients only |
| Socket sessions via `RealtimeApp` | Gradual migration in progress |

**Setup:** [Configure Better Auth](../how-to/configure-better-auth.md). **Data layer:** migrate auth before or with syncdb — see [Upgrade from @terreno/rtk to @terreno/syncdb](../how-to/migrate-rtk-to-syncdb.md) §3–4.

## Production defaults

Set `signupEnabled: false` on `TerrenoApp` to close public registration across the built-in
providers. [Registration and schema access](../reference/api.md#registration-and-schema-access)
covers the flag and the OpenAPI permission options. In every environment, Better Auth closes email and social
registration by default. Legacy Passport separately omits `POST /auth/signup` and
refuses unknown GitHub identities. Existing linked users can still sign in. To accept
new users, open only the intended provider in [the auth configuration](../how-to/configure-better-auth.md).
Review any sign-in plugins that create their own users and any runtime `signUp.isOpen` policy.

Terreno checks cookie sessions against the database by default, so a signed-out cookie
cannot continue authenticating from a cached session. This costs a database lookup.

## Authentication Strategies

### Better Auth (default)

Modern session-based authentication with built-in social OAuth support.

**Flow:**
1. Configure Better Auth with `AUTH_PROVIDER=better-auth` and register `BetterAuthApp`
2. User chooses social provider (Google, GitHub, Apple) or email/password
3. Backend redirects to OAuth provider or validates credentials
4. Better Auth creates session in MongoDB
5. Frontend receives a session cookie (web, default), a bearer session token (native), or, on web with `webAuth: "bearer"`, a bearer token from the `set-auth-token` header. Bearer on web is the option when the web app and the API are on different sites, where browsers block the third-party session cookie. See [Frontend and API on different sites](../how-to/configure-better-auth.md#frontend-and-api-on-different-sites)
6. As the session is created, Terreno looks up the app `User` by `betterAuthId` and creates it if missing (`syncBetterAuthUser`), recording the OAuth provider in `oauthProvider`. An email alone does not prove someone owns an existing account, so a Better Auth user claims an existing `User` with the same email only when Better Auth verified that email or its sign-up password matches that `User`'s passport hash; otherwise the sign-up answers 409 "Verify your email to use this account" before any Better Auth user is created. A `User` that already belongs to another Better Auth account is never relinked (409 `ACCOUNT_ALREADY_EXISTS`). Linking through a verified email removes a legacy password the row never proved with a verified email, and bumps `tokenEpoch`. See [Account linking](account-linking.md). The first authenticated request or socket handshake retries the sync if it did not run. `RealtimeApp` uses the registered `BetterAuthApp` instance for socket sessions without extra wiring
7. `req.user` is that app document for subsequent `modelRouter` permissions. A session whose app `User` has `disabled: true` no longer authenticates: `req.user` stays unset, so protected routes answer 401 and disabling an account ends its live sessions. Better Auth's own routes, such as sign-out, still work

Email/password create omits `oauthProvider`. Apps that never use social login can keep `strict: "throw"` without declaring that field. OAuth create sets `oauthProvider` and the User schema must declare it.

#### Challenges without cookies

Bearer mode sends no cookies, but Better Auth keeps three short-lived values in signed cookies:
the two-factor challenge set when a sign-in needs a second factor, the trust-device token set
when the user ticks "trust this device", and the passkey challenge set by the WebAuthn options
endpoints. A cross-site bearer client never sends them back, so without help it could not finish
a 2FA or passkey sign-in.

When `twoFactor` or `passkey` is configured, Terreno adds a plugin that carries those cookies in
the `X-Terreno-Auth-Challenge` header instead:

1. A bearer client sends the header on every `{basePath}/two-factor/*`, `/passkey/*`, and
   `/sign-in/*` call. It sends `-` when it holds nothing, which opts it in.
2. For a request that sent the header, the response copies each challenge cookie it sets into
   the header as `name=value` pairs (URL search params), still signed with the auth secret. Only
   values that response sets are copied, never cookies the request already had. An expired
   cookie comes back with an empty value. A `rememberMe: false` sign-in's `dont_remember` cookie
   rides along with the two-factor challenge, so the verified session stays short. The header is
   added to `Access-Control-Expose-Headers`, the same way `bearer()` exposes `set-auth-token`.
   A sign-in answered with a two-factor challenge loses its `set-auth-token`, which named the
   session two-factor had just deleted.
3. On those paths the server turns the header back into cookies before Better Auth reads them.
   A real cookie always wins, and only the challenge cookies (plus `dont_remember`) are accepted. The header can
   never set a session cookie, and a tampered value fails Better Auth's signature check (the 2FA
   verify answers 401, a passkey verify 400 `CHALLENGE_NOT_FOUND`, and a tampered trust value
   just asks for the second factor).
4. `@terreno/syncdb/auth`'s bearer mode stores the header under `${storagePrefix}_auth_challenge` in the same
   `bearerStorage` as the bearer token. It never stores a token from a response that asks for a
   second factor. It drops the 2FA challenge and `dont_remember` after a successful verify, and
   everything but the trust-device value on sign-out. The trust-device value stays until the server
   expires it or `trustDeviceDays` runs out, so the device stays trusted across sign-outs.

Clients that do not send the header (cookie mode, native) never receive it, so their challenge
cookies stay httpOnly. That holds only for requests the page's own code does not send with the
header: a script on the page that adds it to a sign-in or verify call can read the challenge
values that call's response sets.

Exposure: in bearer mode the trust-device token lives in web storage beside the bearer token.
Any XSS on the frontend's origin can read both, and a stolen trust value skips the second factor
for that account until it expires (it is still useless without the password). Apps that handle
PHI should pass `bearerStorage: window.sessionStorage`, which ends trust with the tab, and serve
a strict Content-Security-Policy. See
[Frontend and API on different sites](../how-to/configure-better-auth.md#frontend-and-api-on-different-sites).

**Key properties:**
- Session-based (cookies / bearer session) vs. stateless JWT
- A session cookie is sent with requests other sites start, so a cookie-authenticated write counts only when it comes from a trusted origin. Bearer tokens are never sent automatically, so they need no such check
- Built-in OAuth providers with PKCE
- `betterAuthAdapter` for syncdb socket auth
- `sync:auth-expired` socket event when the session is no longer valid

**Endpoints (when enabled):**
- `POST /api/auth/sign-up/email` — Requires `signUp: {mode: "open"}` or an open runtime policy
- `POST /api/auth/signin/email` — Email/password signin
- `GET /api/auth/signin/{provider}` — Initiate OAuth flow (google, github, apple)
- `GET /api/auth/callback/{provider}` — OAuth callback handler
- `POST /api/auth/signout` — Sign out session
- `GET /api/auth/session` — Get current session

**Learn more:** [Configure Better Auth](../how-to/configure-better-auth.md)

### Email/Password (JWT / Local Strategy — legacy)

### Which user model type each path needs

`userModel` options (`TerrenoApp`, `BetterAuthApp`, `createAccess`, `rbacRouter`, `AccountSecurityApp`, `RealtimeApp`, `CommsApp`) take `TerrenoUserModel`: any Mongoose model whose document has `_id`, `admin`, and an optional `email`. A plain model with its own statics and methods needs no cast. The legacy Passport setup (`setupAuth`, `addAuthRoutes`, `setupGitHubAuth`, `addGitHubAuthRoutes`) needs `PassportUserModel`, a model with the `passport-local-mongoose` plugin; `TerrenoApp` checks for it when it mounts those routes. `UserModel` is a deprecated alias of `PassportUserModel`.

Traditional username/password authentication using `passport-local-mongoose`.

**Flow:**
1. User signs up with email and password
2. Password is hashed with pbkdf2 (via passport-local-mongoose)
3. User logs in with credentials
4. Backend validates password and issues JWT tokens
5. Frontend includes JWT in `Authorization` header for subsequent requests

**Endpoints:**
- `POST /auth/signup` — Requires `authOptions.allowSignup: true` or `SIGNUP_DISABLED=false`
- `POST /auth/login` — Authenticate and receive tokens

### Turning legacy auth off (`legacyAuth: false`)

`new TerrenoApp({legacyAuth: false, userModel})` mounts no Passport strategies and none of
the legacy routes. The user model needs no Passport plugin, and `TOKEN_SECRET` and
`REFRESH_TOKEN_SECRET` are not read. Omitting the option keeps legacy auth on and logs one
warning; the default becomes `false` in Terreno 60.

| Route | Mounted by | Better Auth replacement |
| --- | --- | --- |
| `POST /auth/login` | `addAuthRoutes` | `POST {basePath}/sign-in/email` |
| `POST /auth/signup` | `addAuthRoutes` | `POST {basePath}/sign-up/email` |
| `POST /auth/refresh_token` | `addAuthRoutes` | Better Auth session |
| `POST /auth/forgotPassword` | `addAuthRecoveryRoutes` | `sendResetPassword` hook |
| `POST /auth/resetPassword`, `POST /resetPassword` | `addAuthRecoveryRoutes` | Better Auth reset-password |
| `POST /auth/sendVerification` | `addAuthRecoveryRoutes` | `sendVerificationEmail` hook |
| `POST /auth/verifyEmail` | `addAuthRecoveryRoutes` | Better Auth verify-email |

`GET` and `PATCH /auth/me` stay mounted. `authenticateMiddleware` decides per Express app:
without `setupAuth` it never calls Passport, so an unauthenticated request gets 401 (or
continues anonymously when allowed) and a legacy JWT is not accepted. `githubAuth` together
with `legacyAuth: false` throws at `build()`. `legacyAuth: false` with no `BetterAuthApp`
logs one warning and still builds.

Sockets and MCP follow the same switch. A `RealtimeApp` registered on a
`legacyAuth: false` app builds its validator chain without the legacy JWT validator, even
when `TOKEN_SECRET` is set, and an explicit `RealtimeApp` `tokenSecret` option throws at
start (`RealtimeApp tokenSecret requires legacyAuth`). `POST /mcp` does not verify a
`TOKEN_SECRET` JWT; Better Auth sessions, MCP OAuth tokens, and service tokens still work.

### GitHub OAuth Strategy (JWT — legacy)

OAuth 2.0 authentication with GitHub.

**Flow:**
1. User clicks "Sign in with GitHub"
2. Frontend redirects to `GET /auth/github?returnTo=<url>`
3. Backend redirects to GitHub authorization page
4. User grants permissions on GitHub
5. GitHub redirects back to `GET /auth/github/callback`
6. Backend verifies authorization code with GitHub
7. Backend finds/creates user, issues JWT tokens
8. Backend redirects to `returnTo` with tokens in the URL fragment, only when `returnTo` matches
   `githubAuth.allowedReturnTo`; otherwise it returns the tokens as JSON

Every flow carries an OAuth `state` value bound to the starting browser by a signed, HttpOnly,
short-lived cookie. The callback rejects a response without matching state.

**Account Linking:**
- Authenticated users can link their GitHub account via `GET /auth/github/link`. The bearer
  user's ID is recorded in the signed state, and the callback links only to that user, never to
  a session or token present on the callback request
- Multiple authentication methods can be attached to one user account
- Users must have a password set before unlinking GitHub

**Learn more:** [How to add GitHub OAuth](../how-to/add-github-oauth.md)

### MCP service tokens (opt-in, `/mcp` only)

Personal `mcp_` keys for remote MCP clients (Perplexity, Cursor JSON config) that cannot hold a session cookie. `TerrenoApp` must set `mcpServiceTokens`. Users mint keys from `POST /mcp/service-tokens/create` or **Profile → MCP connections**. The plaintext secret is returned **once**; the database stores SHA-256 `tokenHash`.

`extractUserFromHeaders` on `/mcp` tries a `mcp_` Bearer first, then Better Auth, then JWT. A match loads the owning `User` and updates `lastUsedAt`. Revoked, expired, or disabled-user keys resolve to no user, and so does a key minted before the user's last password reset or session revocation (`tokenEpoch` changed since it was issued). MCP OAuth grants end the same way. The same Bearer is ignored on REST, sync, admin, and on the mint/list/revoke routes (a key cannot mint another key).

This is not OAuth 2.1; interactive clients use MCP OAuth below. It is also not the hosted `@terreno/mcp` codegen server ([MCP server reference](../reference/mcp-server.md)).

**Learn more:** [Connect an MCP client with a service token](../how-to/connect-mcp-service-token.md)

### MCP OAuth (opt-in, `/mcp` only)

For a dedicated proxy, the [MCP gateway](../reference/mcp-gateway.md) restricts app-hosted consent by owner and client ID. The managed console groups tools by MCP server. By default admins can also add servers from the console, with credentials encrypted at rest; `MCP_GATEWAY_CONNECTIONS=config` locks servers to deployment code, which sensitive deployments should do (see [Choose who manages connections](../reference/mcp-gateway.md#choose-who-manages-connections)). Admins enable individual tools on each server, then assign permissions to apps or service tokens. Tool access requires the current policy and the exact scopes of the verified connection. Service tokens have separate explicit grants.

Claude.ai connectors and ChatGPT apps cannot paste a static key; they run OAuth 2.1 discovery, get a client id (pre-created by the app, or through dynamic client registration), and run the authorization-code flow with PKCE. With `mcpOAuth` on `TerrenoApp`, Terreno is that authorization server for a JWT app. The app hosts the consent screen and approves or denies as the signed-in user. The client then gets opaque, short-lived `mcpat_` access tokens and rotating `mcprt_` refresh tokens, stored as hashes. On `/mcp`, `extractAuthFromHeaders` resolves `mcpat_` alongside the other credentials, and a request with none gets a `401` RFC 9728 challenge that starts discovery. OAuth access tokens are ignored on REST, like service tokens.

Every part of it is opt-in. Without `mcpOAuth.enabled` there are no OAuth routes, discovery documents, or challenge. Dynamic client registration is on by default, because clients such as Cursor and Shade register themselves and cannot be handed a `client_id`. An open registration endpoint lets anyone create a client, so it makes public PKCE clients only, refuses redirects that run code, caps new clients at 20 an hour and 500 in total, and the consent screen names where the user is sent back to. Registering grants nothing: the user still approves. Set `dynamicClientRegistration: false` to serve only clients the app creates as `McpOAuthClient` documents.

Scopes are enforced once the app sets `mcpOAuth.grants` (the `"readOnly"` or `"readWrite"` preset, `"perTool"`, or its own grants). With `"perTool"` each tool is its own grant, so consent is given tool by tool and one granted tool never unlocks another. Under the presets, every MCP tool is a `read` or a `write` tool, and an OAuth token sees and can call only the tools its approved grants allow; write implies read, because every non-empty set of checkboxes the user leaves on must still be usable. The user can narrow the grants on the consent screen, and approve issues exactly that subset. Grants limit only OAuth tokens: the user's own session, a JWT, and a service token are not delegated access, so they keep every tool. Without `grants` the default `mcp` scope stays unenforced, so existing deployments are unchanged. The prebuilt consent page, `TerrenoOAuthConsentScreen` from `@terreno/syncdb/auth`, reuses `TerrenoLoginScreen` for signed-out visitors, so consent offers the same sign-in methods as the app.

Consent can also live in the API itself. With `mcpOAuth.consent.mode: "builtin"`, `/oauth/authorize` sends the browser to a server-rendered page at `/oauth/consent/:request` that asks for email, password, and an authenticator code on every approval. It exists for single-owner apps that have no consent SPA, and so that granting an agent access never rests on a long-lived browser session: each approval is a fresh password plus second factor. The page checks both against Better Auth in-process. The password goes through the user's credential account, as the legacy login does. Better Auth's own `verify-totp` endpoint needs a session or a sign-in challenge and creates a session, so the page instead reads the user's `twoFactor` record, decrypts its secret with Better Auth's `symmetricDecrypt`, and checks the code itself (RFC 6238, 30 s steps, one step of drift). No session is created. Lockout and used codes are stored in Mongo (`McpOAuthConsentAttempt`, expired by TTL indexes), so they hold across instances. `consent.requireAdmin` and `consent.requireTwoFactor` limit who may approve, on this page and on the JSON approve endpoint. Together with an allowlist of Claude's Client ID Metadata Documents, an app can be added to Claude.ai by URL alone, and only its owner can approve it.

Revocation works on token families: every pair rotated from one approval shares a `familyId`. Revoking a family writes a tombstone before revoking its pairs, and issuing into a tombstoned family fails, checked again after the new pair is written. That closes the races where a refresh or code exchange that already passed its single-use check would otherwise issue a live pair after a concurrent reuse revoked the family.

**Learn more:** [Enable MCP OAuth for a JWT app](../how-to/enable-mcp-oauth.md)

### Which credential authenticated the request

`getCurrentRequestContext()?.credential` is `"jwt"`, `"better-auth-session"`, `"mcp-service-token"`, or `"oauth"`. Service tokens and OAuth tokens are delegated: an agent holds them on the user's behalf. Permission code that grants broad access (an admin bypass, cross-tenant reads) should check the credential and keep that access to the user's own session. See [Request credential](../reference/api.md#request-credential).

### Anonymous Strategy (JWT — legacy)

Allows limited access without authentication.

**Use case:** Public read access to certain resources while requiring authentication for writes.

``````typescript
import {Permissions} from "@terreno/api";

modelRouter(Model, {
  permissions: {
    list: [Permissions.IsAuthenticatedOrReadOnly],
    read: [Permissions.IsAuthenticatedOrReadOnly],
    create: [Permissions.IsAuthenticated],
  },
});
``````

## JWT Token System (legacy)

> JWT/Passport auth is **legacy**. It remains supported through the current major line but is not the recommended path for new apps. Prefer Better Auth above.

### Token Types

**Access Token (short-lived)**
- Default expiration: 15 minutes (`TOKEN_EXPIRES_IN`)
- Used for API requests
- Included in `Authorization: Bearer <token>` header (or the `jwt` cookie). Other
  `Authorization` schemes are never read as a JWT
- Contains user ID and permissions in payload
- Rejected with 401 once the user is `disabled`. Login, refresh, password reset, and GitHub
  sign-in also stop issuing tokens to a disabled user, so disabling an account ends its access

**Refresh Token (long-lived)**
- Default expiration: 30 days (`REFRESH_TOKEN_EXPIRES_IN`)
- Used only to obtain new access tokens
- Stored securely on client
- Cannot be used for API requests

### Token Payload

Access and refresh tokens contain:

``````json
{
  "id": "507f1f77bcf86cd799439011",  // User ID (the frontend reads the signed-in user from it)
  "sid": "4f9c…",                     // Session ID, kept across refreshes
  "te": 0,                            // User token epoch; bumping it revokes refresh tokens
  "iat": 1709000000,                  // Issued at (timestamp)
  "exp": 1709000900,                  // Expires at (timestamp)
  "iss": "your-app-name"              // Issuer (from TOKEN_ISSUER env var)
}
``````

Add claims with `authOptions.generateJWTPayload`. `id`, `sid`, and `te` always win over
custom claims:

``````typescript
new TerrenoApp({
  legacyAuth: true,
  userModel: User,
  authOptions: {
    generateJWTPayload: (user) => ({
      sub: user._id,
      admin: user.admin,
      role: user.role,  // Custom field
    }),
  },
});
``````

### Token Refresh Flow

1. Before each request, the frontend checks the stored access token. With under two minutes
   left (or already expired), it calls `POST /auth/refresh_token` with the refresh token first.
2. If a request still returns `401 Unauthorized`, the frontend refreshes and retries the
   request once.
3. The backend verifies the refresh token and the user's token epoch, then returns a new
   access and refresh token pair (`{data: {token, refreshToken}}`).
4. Concurrent requests share one refresh call.
5. If the backend rejects the refresh, the frontend clears both tokens and signs out. A
   network failure or timeout keeps the session and the current token.

`jwtAuthAdapter` from `@terreno/syncdb/auth` does this for the syncdb request client and
`createSyncDb` (it replaces `@terreno/rtk`'s `emptyApi` base query).

## Frontend Integration

### Session State (Better Auth)

`@terreno/syncdb/auth` owns the frontend session. One Better Auth client feeds three
consumers:

- `SessionProvider` / `useSession()` — `{userId, user, isLoading, isAuthenticated, error,
  logout, refresh}` for screens and routing.
- `betterAuthAdapter(bridgeBetterAuthReactClient(client))` — the `AuthProvider` that
  `createSyncDb` and the API client use for bearer tokens and 401 refresh.
- The Better Auth client itself — `signIn.email`, `signIn.social`, password reset.

The session store reads `getSession()` on start and then follows Better Auth's session atom,
which fires after sign-in, sign-out, and user switches. A failed background read keeps the
current session: a network blip is not a logout. `logout()` signs out of Better Auth, signs
out syncdb clients (which wipe local data when created with `wipeOnSignOut`), runs the app's
`onLogout`, and clears the session. This replaces the `@terreno/rtk` Better Auth Redux slice.
See [syncdb reference: Auth](../reference/syncdb.md#auth).

### Session State (JWT, legacy)

JWT apps use the same `SessionProvider` / `useSession()` with a different session source.
`jwtAuthAdapter({baseUrl})` returns one object that is both:

- the `AuthProvider` for `createSyncDb` and `createApiClient` (bearer token, refresh before
  expiry, refresh on 401), and
- the `source` for `SessionProvider` (it pushes every sign-in and sign-out to the session).

`useJwtAuth({adapter})` gives screens `login`, `signup`, `googleLogin`, `resetPassword`, and
`logout`, plus `isAuthenticating` and `error`. `logout` goes through the `SessionProvider`, so
syncdb clients sign out and `onLogout` runs. The signed-in user is the `id` claim of the stored
token (`user` is `{id}`); load the profile from `/auth/me`. A refresh the server rejects signs
the session out on its own. This replaces `@terreno/rtk`'s `generateAuthSlice` and Redux store.
See [syncdb reference: JWT auth](../reference/syncdb.md#jwt-auth-legacy).

`getTokenExpirationTimes()` and `shouldShowStillThereModal()` read the stored tokens for
"are you still there?" prompts (the modal shows with 65 seconds or less left on the refresh
token).

### Token Storage

**Mobile (iOS/Android):**
- Uses `expo-secure-store` for encrypted storage
- Tokens stored in device keychain

**Web:**
- Uses `@react-native-async-storage/async-storage`
- Falls back to localStorage
- SSR-safe (checks `typeof window`)

**Storage keys** (the same keys `@terreno/rtk` used, so signed-in users stay signed in after
the move):
- `AUTH_TOKEN` — Access token
- `REFRESH_TOKEN` — Refresh token

## User writes

On first registration Terreno sets admin flags to false and initializes roles and organization
IDs to empty arrays on schemas that declare them. Subsequent logins preserve explicit grants.
Signup and self-service updates ignore authority and credential fields, including
`admin`, `isAdmin`, `roles`, `hash`, and `salt`. The shared REST, sync and MCP write
handlers protect these fields on the registered user model even without RBAC.
For non-admin users without RBAC they also ignore identity bindings and email changes
on ordinary updates. Use the dedicated account flows for those changes. Allowlist
application-specific profile fields in your transformer.

## Permission System

Permissions control access to modelRouter endpoints.

### Built-in Permissions

| Permission | Description |
|-----------|-------------|
| `IsAny` | Always allows (public access) |
| `IsAuthenticated` | Requires valid JWT (non-anonymous) |
| `IsAdmin` | Requires `user.admin === true` |
| `IsOwner` | Requires admin or `obj.ownerId === user.id` |
| `IsAuthenticatedOrReadOnly` | Auth required for writes, anyone can read |
| `IsOwnerOrReadOnly` | Owner or admin for writes, anyone can read |

`IsAuthenticated`, `IsOwner`, and `IsOrganizationMember` reject anonymous users
even before a document exists. `IsOwnerOrReadOnly` still allows public reads.
Pair owner-scoped lists with `OwnerQueryFilter` and assign `ownerId` from the
authenticated user in `preCreate`. Custom permissions must check the caller on
create. Use `IsAdmin` or an explicit resource policy for shared administrative
writes. Limit profile access to `/auth/me` or check the target user ID explicitly.

### Permission Evaluation

Permissions are evaluated as an **AND** operation — all permissions in the array must return `true`:

``````typescript
permissions: {
  update: [Permissions.IsAuthenticated, Permissions.IsOwner],
  // Both conditions must be true
}
``````

### Owner scope on writes

Object permissions such as `IsOwner` first run against the document as it was loaded. On
create and update, modelRouter also checks the document as it will be written. A user cannot
create a record that names another user as `ownerId`, or move their own record to another
user, even when the router has no `preUpdate` that strips `ownerId`. RBAC routers get the same
check from their role scopes and `access.scope`. Admins can still reassign owners. See
[modelRouter write scope](../reference/api.md#modelrouter-write-scope).

### Custom Permissions

Create custom permission functions:

``````typescript
const IsPremiumUser = (user, obj, method) => {
  return user?.subscription === "premium";
};

modelRouter(Model, {
  permissions: {
    create: [Permissions.IsAuthenticated, IsPremiumUser],
  },
});
``````

### Why changing the email needs the current password

The account email is where password-reset links go. If a session alone could change it, anyone
holding a stolen or borrowed session could move the recovery address to a mailbox they control,
request a reset, and keep the account after the session ends. So `PATCH /auth/me` asks for the
current password before it changes the mailbox, and then tells the old address that the change
happened. The notice holds no link or token, so forwarding it or leaving it in an inbox exposes
nothing that acts on the account.

The check uses whichever password the user has: the passport-local-mongoose hash, or, for a
Better Auth user with no passport hash, the Better Auth credential. A user who signed up only
through a social provider has no password to confirm, so they must set one through the reset
flow first. Wrong attempts share the passport lockout with login rather than a separate counter.
The new email is not held as pending and existing sessions are not ended; the notice to the old
address is the signal that lets the owner react. Status codes and messages are in the
[API reference](../reference/api.md#changing-the-email-on-patch-authme).

## Security Best Practices

### Backend

✅ **Do:**
- Use environment variables for secrets (`TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`)
- Set strong, unique secrets in production (at least 32 characters)
- Use HTTPS in production
- Validate token issuer (`TOKEN_ISSUER`)
- Set appropriate token expiration times
- `TerrenoApp` rate limiting (on by default) puts login/signup/refresh in the stricter `auth` bucket (20 / 15 min). Keep it on and pass `trustProxy: 1` on Cloud Run. See [Rate limiting](../how-to/rate-limiting.md).
- Keep login/signup/refresh reachable when the client still sends an expired access JWT. Those three routes skip JWT verification; `/auth/me` and other APIs still 401.
- Log authentication failures

❌ **Don't:**
- Commit secrets to version control
- Use the same secret for tokens and refresh tokens
- Store sensitive data in JWT payload (it's base64, not encrypted)
- Allow infinite token lifetimes

### Frontend

✅ **Do:**
- Use SecureStore on mobile for token storage
- Clear tokens on logout
- Handle token expiration gracefully
- Show user feedback during auth flows
- Validate tokens before making authenticated requests

❌ **Don't:**
- Store tokens in localStorage on web when frontend and API share a site (use httpOnly cookies). When they are on different sites, Better Auth's `webAuth: "bearer"` mode is the supported way to keep a web token: it accepts the XSS and shared-device risk of web storage, and `bearerStorage: window.sessionStorage` narrows the second. See [Frontend and API on different sites](../how-to/configure-better-auth.md#frontend-and-api-on-different-sites)
- Log tokens to console
- Send tokens in URL query parameters (MCP service tokens included)
- Ignore token refresh failures

## Environment Variables

Required for authentication:

``````bash
# JWT Configuration
TOKEN_SECRET=your-secret-key-min-32-chars
TOKEN_ISSUER=your-app-name
REFRESH_TOKEN_SECRET=different-secret-key-min-32-chars
SESSION_SECRET=session-secret-min-32-chars

# Optional: Custom expiration times
TOKEN_EXPIRES_IN=15m
REFRESH_TOKEN_EXPIRES_IN=30d

# GitHub OAuth (if using)
GITHUB_CLIENT_ID=your_github_client_id
GITHUB_CLIENT_SECRET=your_github_client_secret
GITHUB_CALLBACK_URL=http://localhost:4000/auth/github/callback

# Optional: Disable user registration
SIGNUP_DISABLED=false
``````

## Authentication Middleware

### Protecting Routes

Use `authenticateMiddleware()` to require authentication:

``````typescript
import {authenticateMiddleware, asyncHandler} from "@terreno/api";

router.get("/protected", [
  authenticateMiddleware(),
  asyncHandler(async (req, res) => {
    // req.user is populated with authenticated user
    const userId = req.user?._id;
    return res.json({userId});
  }),
]);
``````

### Anonymous Access

Allow unauthenticated requests but populate `req.user` if token is present:

``````typescript
router.get("/public", [
  authenticateMiddleware({anonymous: true}),
  asyncHandler(async (req, res) => {
    // req.user is populated if token provided, undefined otherwise
    const isLoggedIn = !!req.user;
    return res.json({isLoggedIn});
  }),
]);
``````

## Troubleshooting

### "Invalid token"

- Token has expired — frontend should refresh
- Token signature invalid — check `TOKEN_SECRET` matches
- Token issuer mismatch — verify `TOKEN_ISSUER` is correct

### "No auth token provided"

- Missing `Authorization` header
- Header format incorrect (should be `Bearer <token>`)

### Token refresh fails

- Refresh token expired — user must log in again
- `REFRESH_TOKEN_SECRET` mismatch between token creation and validation
- Refresh token revoked (user logged out)

### User logged out unexpectedly

- Access token expired and refresh failed
- Backend `TOKEN_SECRET` changed (invalidates all tokens)
- Token storage cleared (app reinstall, cache clear)

## Advanced Topics

### Custom User Fields in Token

Add custom fields to JWT payload:

``````typescript
new TerrenoApp({
  legacyAuth: true,
  userModel: User,
  authOptions: {
    generateJWTPayload: (user) => ({
      sub: user._id,
      admin: user.admin,
      organizationId: user.organizationId,
      roles: user.roles,
    }),
  },
});
``````

### Multi-Tenant Authentication

Scope users to organizations:

``````typescript
const queryFilter = (user, _query) => ({
  organizationId: user?.organizationId,
});

modelRouter(Model, {
  permissions: {list: [Permissions.IsAuthenticated]},
  queryFilter,
});
``````

### Webhook Authentication

Verify signatures on `WebhooksApp` using `req.rawBody`. Do not `JSON.stringify(req.body)`
and do not put webhook POSTs in OpenAPI.

```typescript
import {hmacSignature, TerrenoApp, WebhooksApp} from "@terreno/api";

const webhooks = new WebhooksApp({idempotency: {store: "mongo"}});
webhooks.route({
  path: "/webhooks/example",
  source: "example",
  verify: hmacSignature({secret: process.env.WEBHOOK_SECRET!, header: "X-Webhook-Signature"}),
  eventId: (req) => String((req.body as {id?: string})?.id ?? ""),
  handler: async () => undefined,
});

new TerrenoApp({userModel: User}).register(webhooks).start();
```

See [Receive inbound webhooks](../how-to/inbound-webhooks.md).

## Learn More

- [Receive inbound webhooks](../how-to/inbound-webhooks.md)
- [Add GitHub OAuth](../how-to/add-github-oauth.md)
- [Create a model](../how-to/create-a-model.md)
- [API reference](../reference/api.md)
- [Upgrade from @terreno/rtk to @terreno/syncdb](../how-to/migrate-rtk-to-syncdb.md)
