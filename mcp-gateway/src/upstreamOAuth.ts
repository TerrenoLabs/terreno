/**
 * The gateway as an OAuth client of an upstream MCP server: discovery (RFC 9728, RFC 8414),
 * dynamic registration (RFC 7591), the PKCE authorization code flow, and refresh. Refresh-token
 * rotation with reuse detection means two refreshes of one token end the upstream grant, so a
 * refresh runs under a lease on the connection row and in-process single flight.
 */
import {createHash, randomBytes} from "node:crypto";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  type FetchLike,
  OAuthError,
  type OAuthTokens,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import {logger} from "@terreno/api";
import type mongoose from "mongoose";
import {
  decryptCredential,
  encryptCredential,
  type GatewayConnectionDocument,
  type GatewayConnectionOAuth,
  gatewayUpstreamClientModel,
} from "./connections";

/** Upstream OAuth calls get their own deadline so a refresh can't consume a whole tool call. */
const OAUTH_TIMEOUT_MS = 8000;
/** Refresh this long before expiry, so a token never expires mid-call. */
const REFRESH_MARGIN_MS = 60000;
/** How long one instance holds the right to refresh a connection. */
const LEASE_MS = 20000;
/** How long a waiting caller polls for another instance's refresh. */
const WAIT_MS = 10000;
const WAIT_STEP_MS = 250;

/**
 * Shown to admins when the upstream refuses the stored sign-in.
 * @internal Exported for tests.
 */
export const SIGN_IN_AGAIN = "The server ended this sign-in. Sign in again.";

export class UpstreamOAuthError extends Error {}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** Whether a URL the upstream's metadata names may be fetched. */
const isAllowedUrl = (value: string | URL, allowLoopback: boolean): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) {
    return false;
  }
  if (url.protocol === "https:") {
    return true;
  }
  return allowLoopback && url.protocol === "http:" && LOOPBACK.has(url.hostname);
};

/**
 * Fetch for upstream OAuth: https only (loopback http when allowed), no redirects, a deadline.
 * The upstream's metadata chooses these hosts, so every hop is checked, not only the first.
 * @internal Exported for tests.
 */
export const createOAuthFetch =
  (allowLoopback: boolean): FetchLike =>
  async (url, init) => {
    if (!isAllowedUrl(url, allowLoopback)) {
      throw new UpstreamOAuthError(`Refusing to contact ${String(url)}`);
    }
    return fetch(url, {
      ...init,
      redirect: "error",
      signal: init?.signal ?? AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
  };

export const hashState = (state: string): string =>
  createHash("sha256").update(state).digest("base64url");

/** @internal Exported for tests. */
export const tokenAad = (connectionId: string): string => `${connectionId}:oauth`;
export const verifierAad = (stateHash: string): string => `${stateHash}:verifier`;

interface StoredTokens {
  access_token: string;
  refresh_token?: string;
}

export const sealTokens = (
  key: Buffer,
  connectionId: string,
  tokens: OAuthTokens
): Pick<GatewayConnectionOAuth, "tokens" | "expiresAt" | "scope"> => ({
  expiresAt:
    typeof tokens.expires_in === "number"
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : undefined,
  scope: tokens.scope,
  tokens: encryptCredential(
    key,
    JSON.stringify({access_token: tokens.access_token, refresh_token: tokens.refresh_token}),
    tokenAad(connectionId)
  ),
});

const openTokens = (key: Buffer, connectionId: string, oauth: GatewayConnectionOAuth) =>
  JSON.parse(decryptCredential(key, oauth.tokens, tokenAad(connectionId))) as StoredTokens;

export interface UpstreamAuthorization {
  authorizationUrl: string;
  codeVerifier: string;
  clientId: string;
  metadata: Record<string, unknown>;
  resource: string;
}

/**
 * Discover the upstream's authorization server, reuse or register this gateway as a public
 * client, and build the authorization URL the admin's browser opens.
 */
export const beginUpstreamAuthorization = async ({
  url,
  issuer,
  redirectUri,
  state,
  allowLoopback,
  clientName,
  register = false,
}: {
  url: string;
  issuer: string;
  redirectUri: string;
  state: string;
  allowLoopback: boolean;
  clientName: string;
  /**
   * Register a new client even when one is stored. Signing in to a server again uses this, since
   * the upstream may have revoked or pruned the old client and its authorize page would refuse it.
   */
  register?: boolean;
}): Promise<UpstreamAuthorization> => {
  const fetchFn = createOAuthFetch(allowLoopback);
  const info = await discoverOAuthServerInfo(url, {fetchFn});
  const metadata = info.authorizationServerMetadata;
  if (!metadata) {
    throw new UpstreamOAuthError("This server does not offer OAuth sign-in");
  }
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint]) {
    if (!isAllowedUrl(endpoint, allowLoopback)) {
      throw new UpstreamOAuthError(`The server's sign-in endpoint ${endpoint} is not allowed`);
    }
  }
  // RFC 8707: tokens are bound to the protected resource; Terreno refuses any other value.
  const advertised = info.resourceMetadata?.resource;
  const resource =
    advertised && new URL(advertised).origin === new URL(url).origin ? advertised : url;
  const scopes = info.resourceMetadata?.scopes_supported ?? metadata.scopes_supported;
  const scope = scopes?.length ? scopes.join(" ") : undefined;

  const Clients = gatewayUpstreamClientModel();
  const authorizationServer = metadata.issuer;
  const [known] = register
    ? []
    : await Clients.find({authorizationServer, issuer, redirectUri}).limit(1).lean();
  let clientId = known?.clientId;
  if (!clientId) {
    if (!metadata.registration_endpoint) {
      throw new UpstreamOAuthError(
        "This server does not let the gateway register as a client. Use an access token."
      );
    }
    const registered = await registerClient(info.authorizationServerUrl, {
      clientMetadata: {
        client_name: clientName,
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [redirectUri],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      fetchFn,
      metadata,
      scope,
    });
    clientId = registered.client_id;
    await Clients.updateOne(
      {authorizationServer, issuer, redirectUri},
      {$set: {clientId}},
      {upsert: true}
    );
  }
  const started = await startAuthorization(info.authorizationServerUrl, {
    clientInformation: {client_id: clientId},
    metadata,
    redirectUrl: redirectUri,
    resource: new URL(resource),
    scope,
    state,
  });
  return {
    authorizationUrl: started.authorizationUrl.href,
    clientId,
    codeVerifier: started.codeVerifier,
    metadata: metadata as Record<string, unknown>,
    resource,
  };
};

/** Redeem the authorization code the upstream sent back to the gateway's callback. */
export const finishUpstreamAuthorization = async ({
  metadata,
  clientId,
  code,
  iss,
  codeVerifier,
  redirectUri,
  resource,
  allowLoopback,
  forgetClient,
}: {
  metadata: Record<string, unknown>;
  clientId: string;
  code: string;
  iss?: string;
  codeVerifier: string;
  redirectUri: string;
  resource: string;
  allowLoopback: boolean;
  forgetClient: () => Promise<void>;
}): Promise<OAuthTokens> => {
  const authorizationServer = String(metadata.issuer);
  try {
    return await exchangeAuthorization(authorizationServer, {
      authorizationCode: code,
      clientInformation: {client_id: clientId},
      codeVerifier,
      fetchFn: createOAuthFetch(allowLoopback),
      iss,
      metadata: metadata as Parameters<typeof exchangeAuthorization>[1]["metadata"],
      redirectUri,
      resource: new URL(resource),
    });
  } catch (error) {
    // The upstream may have pruned or revoked our client; register again on the next sign-in.
    if (error instanceof OAuthError && error.code === "invalid_client") {
      await forgetClient();
    }
    throw error;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hands out a current upstream access token for each OAuth connection. Tokens live in Mongo, so
 * every instance sees the latest; only the instance holding a connection's lease refreshes it.
 */
export const createUpstreamTokenSource = ({
  Connection,
  key,
  allowLoopback,
  onSignInEnded,
}: {
  Connection: mongoose.Model<GatewayConnectionDocument>;
  key: Buffer;
  allowLoopback: boolean;
  onSignInEnded: () => Promise<void>;
}) => {
  const inFlight = new Map<string, Promise<string>>();

  const load = async (connectionId: string) => {
    const row = await Connection.findById(connectionId).select("+oauth").lean();
    if (!row?.oauth?.tokens?.data) {
      throw new UpstreamOAuthError("This connection is not signed in");
    }
    return row.oauth;
  };
  const fresh = (oauth: GatewayConnectionOAuth): boolean =>
    !oauth.expiresAt || oauth.expiresAt.getTime() - REFRESH_MARGIN_MS > Date.now();

  const refresh = async (connectionId: string, oauth: GatewayConnectionOAuth): Promise<string> => {
    const stored = openTokens(key, connectionId, oauth);
    if (!stored.refresh_token) {
      throw new UpstreamOAuthError("The access token expired and the server gave no refresh token");
    }
    let tokens: OAuthTokens;
    try {
      tokens = await refreshAuthorization(String(oauth.metadata.issuer), {
        clientInformation: {client_id: oauth.clientId},
        fetchFn: createOAuthFetch(allowLoopback),
        metadata: oauth.metadata as Parameters<typeof refreshAuthorization>[1]["metadata"],
        refreshToken: stored.refresh_token,
        resource: new URL(oauth.resource),
      });
    } catch (error) {
      if (error instanceof OAuthError && ["invalid_grant", "invalid_client"].includes(error.code)) {
        // The client may be what the upstream revoked; register a new one on the next sign-in.
        await gatewayUpstreamClientModel().deleteMany({clientId: oauth.clientId});
        await Connection.updateOne(
          {_id: connectionId},
          {$set: {"oauth.error": SIGN_IN_AGAIN}, $unset: {"oauth.refreshLeaseUntil": ""}}
        );
        logger.warn("MCP gateway upstream sign-in ended", {connectionId});
        await onSignInEnded();
        throw new UpstreamOAuthError(SIGN_IN_AGAIN);
      }
      await Connection.updateOne({_id: connectionId}, {$unset: {"oauth.refreshLeaseUntil": ""}});
      throw error;
    }
    // Servers that don't rotate refresh tokens omit a new one; keep the one we have.
    const sealed = sealTokens(key, connectionId, {
      ...tokens,
      refresh_token: tokens.refresh_token ?? stored.refresh_token,
    });
    await Connection.updateOne(
      {_id: connectionId, "oauth.tokenVersion": oauth.tokenVersion},
      {
        $inc: {"oauth.tokenVersion": 1},
        $set: {
          "oauth.expiresAt": sealed.expiresAt,
          "oauth.tokens": sealed.tokens,
          ...(sealed.scope ? {"oauth.scope": sealed.scope} : {}),
        },
        $unset: {"oauth.error": "", "oauth.refreshLeaseUntil": ""},
      }
    );
    return tokens.access_token;
  };

  const current = async (connectionId: string): Promise<string> => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const oauth = await load(connectionId);
      if (oauth.error) {
        throw new UpstreamOAuthError(oauth.error);
      }
      if (fresh(oauth)) {
        return openTokens(key, connectionId, oauth).access_token;
      }
      const now = new Date();
      // Claim the lease only on the token version just read, so a finished refresh isn't redone.
      const claimed = await Connection.updateOne(
        {
          _id: connectionId,
          $or: [
            {"oauth.refreshLeaseUntil": {$exists: false}},
            {"oauth.refreshLeaseUntil": null},
            {"oauth.refreshLeaseUntil": {$lt: now}},
          ],
          "oauth.tokenVersion": oauth.tokenVersion,
        },
        {$set: {"oauth.refreshLeaseUntil": new Date(now.getTime() + LEASE_MS)}}
      );
      if (claimed.modifiedCount === 1) {
        return refresh(connectionId, oauth);
      }
      if (Date.now() > deadline) {
        throw new UpstreamOAuthError("Timed out waiting for another instance to refresh");
      }
      await sleep(WAIT_STEP_MS);
    }
  };

  /** A current access token for the connection, refreshing it first when it is about to expire. */
  const bearerFor = (connectionId: string): Promise<string> => {
    const running = inFlight.get(connectionId);
    if (running) {
      return running;
    }
    const next = current(connectionId).finally(() => inFlight.delete(connectionId));
    inFlight.set(connectionId, next);
    return next;
  };

  return {bearerFor};
};

export const newState = (): string => randomBytes(32).toString("base64url");
