import {createCipheriv, createDecipheriv, randomBytes} from "node:crypto";
import {createdUpdatedPlugin} from "@terreno/api";
import mongoose from "mongoose";

/** Where upstream MCP connections come from. */
export type GatewayConnectionsMode = "admin" | "config";

/** Environment variable that locks connections to deployment config. */
export const CONNECTIONS_ENV = "MCP_GATEWAY_CONNECTIONS";
/** Environment variable holding the key that encrypts admin-entered upstream credentials. */
export const CREDENTIAL_KEY_ENV = "MCP_GATEWAY_CREDENTIAL_KEY";

/**
 * Resolve the connections mode. The environment can only tighten the host's choice: with
 * `MCP_GATEWAY_CONNECTIONS=config` set, admin-managed connections are off whatever the code says.
 */
export const resolveConnectionsMode = (
  option: GatewayConnectionsMode | undefined,
  env: string | undefined = process.env[CONNECTIONS_ENV]
): GatewayConnectionsMode => {
  const fromEnv = env?.trim().toLowerCase();
  if (fromEnv && fromEnv !== "config" && fromEnv !== "admin") {
    throw new Error(`${CONNECTIONS_ENV} must be "config" or "admin", got "${env}"`);
  }
  if (option !== undefined && option !== "config" && option !== "admin") {
    throw new Error(`connections must be "config" or "admin", got "${String(option)}"`);
  }
  return fromEnv === "config" || option === "config" ? "config" : "admin";
};

/** Parse a 32-byte AES key given as 64 hex characters or base64. Returns undefined when unset. */
export const parseCredentialKey = (value: string | undefined): Buffer | undefined => {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error(`${CREDENTIAL_KEY_ENV} must be 32 bytes as 64 hex characters or base64`);
  }
  return key;
};

export interface EncryptedCredential {
  iv: string;
  tag: string;
  data: string;
}

/** AES-256-GCM, bound to the connection ID so a ciphertext cannot be moved to another row. */
export const encryptCredential = (
  key: Buffer,
  plaintext: string,
  connectionId: string
): EncryptedCredential => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(connectionId));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    data: data.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
};

export const decryptCredential = (
  key: Buffer,
  {iv, tag, data}: EncryptedCredential,
  connectionId: string
): string => {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(connectionId));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString(
    "utf8"
  );
};

interface StoredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** How the gateway authenticates to an upstream: a pasted bearer, or tokens from an OAuth sign-in. */
type GatewayConnectionAuth = "token" | "oauth";

/** OAuth state for a connection signed in through the upstream's authorization server. */
export interface GatewayConnectionOAuth {
  /** Authorization server metadata (RFC 8414) the tokens came from. */
  metadata: Record<string, unknown>;
  clientId: string;
  resource: string;
  scope?: string;
  /** `{access_token, refresh_token}` as JSON, AES-256-GCM encrypted. */
  tokens: EncryptedCredential;
  expiresAt?: Date;
  /** Bumped on every refresh; a refresh only lands on the version it read. */
  tokenVersion: number;
  /** While in the future, one instance holds the right to refresh. */
  refreshLeaseUntil?: Date;
  /** Set when the upstream refuses the refresh token, so an admin signs in again. */
  error?: string;
}

export interface GatewayConnectionDocument {
  _id: mongoose.Types.ObjectId;
  issuer: string;
  authType?: GatewayConnectionAuth;
  oauth?: GatewayConnectionOAuth;
  name: string;
  url: string;
  /** The prefix an admin chose. Blank lets the gateway choose one when tool names clash. */
  prefix: string;
  /** The prefix the gateway serves this connection's tools under. */
  toolPrefix?: string;
  /** Tools that shared a name with another server when the gateway chose `toolPrefix`. */
  prefixClashes?: ToolClash[];
  readOnlyTools: string[];
  excludeTools: string[];
  credential?: EncryptedCredential;
  credentialRevision: number;
  tools: StoredTool[];
  discoveredAt?: Date;
  created: Date;
  updated: Date;
}

/** A tool name this server shares with another server or the deployment config. */
export interface ToolClash {
  /** The name both servers would serve. */
  tool: string;
  /** The server that already serves the name. */
  server: string;
}

const encryptedField = {
  data: {description: "Ciphertext, base64", type: String},
  iv: {description: "Initialization vector, base64", type: String},
  tag: {description: "GCM authentication tag, base64", type: String},
};

const connectionSchema = new mongoose.Schema<GatewayConnectionDocument>(
  {
    authType: {
      default: "token",
      description: "token: a pasted bearer; oauth: tokens from signing in to the upstream",
      enum: ["token", "oauth"],
      type: String,
    },
    credential: {
      _id: false,
      description: "Upstream bearer, AES-256-GCM encrypted with MCP_GATEWAY_CREDENTIAL_KEY",
      select: false,
      type: encryptedField,
    },
    credentialRevision: {
      default: 0,
      description: "Bumped when the credential changes so its tools need new consent",
      type: Number,
    },
    discoveredAt: {description: "When the tool snapshot was last listed", type: Date},
    excludeTools: {description: "Remote tool names never offered", type: [String]},
    issuer: {
      description: "Issuer origin that owns this connection",
      index: true,
      required: true,
      type: String,
    },
    name: {description: "Display name for admins", required: true, trim: true, type: String},
    oauth: {
      _id: false,
      description: "Tokens and client from an OAuth sign-in to the upstream",
      select: false,
      type: {
        clientId: {description: "Client ID the upstream registered for this gateway", type: String},
        error: {description: "Why the stored sign-in stopped working", type: String},
        expiresAt: {description: "When the access token expires", type: Date},
        metadata: {
          description: "Upstream authorization server metadata",
          type: mongoose.Schema.Types.Mixed,
        },
        refreshLeaseUntil: {description: "Refresh lock held by one instance", type: Date},
        resource: {description: "RFC 8707 resource the tokens are bound to", type: String},
        scope: {description: "Scope the upstream granted", type: String},
        tokens: {
          _id: false,
          description: "Access and refresh tokens, AES-256-GCM encrypted",
          type: encryptedField,
        },
        tokenVersion: {default: 0, description: "Bumped on every token refresh", type: Number},
      },
    },
    prefix: {
      default: "",
      description: "Prefix an admin chose; blank lets the gateway prefix clashing servers",
      type: String,
    },
    prefixClashes: {
      description: "Tool names shared with another server when the gateway chose the prefix",
      type: [
        {
          _id: false,
          server: {description: "Server that already serves the name", type: String},
          tool: {description: "Name both servers would serve", type: String},
        },
      ],
    },
    readOnlyTools: {description: "Remote tool names verified as read-only", type: [String]},
    toolPrefix: {description: "Prefix the gateway serves every tool name under", type: String},
    tools: {
      description: "Snapshot of the upstream's tools/list, refreshed by an admin",
      type: [
        {
          _id: false,
          description: {description: "Tool description from the upstream", type: String},
          inputSchema: {description: "Tool input JSON Schema", type: mongoose.Schema.Types.Mixed},
          name: {description: "Remote tool name", required: true, type: String},
        },
      ],
    },
    url: {description: "Normalized MCP endpoint URL", required: true, type: String},
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}, versionKey: false}
);
connectionSchema.plugin(createdUpdatedPlugin);

export const gatewayConnectionModel = (): mongoose.Model<GatewayConnectionDocument> =>
  (mongoose.models.McpGatewayConnection as mongoose.Model<GatewayConnectionDocument>) ??
  mongoose.model<GatewayConnectionDocument>("McpGatewayConnection", connectionSchema);

/** Connection fields an admin chose before signing in, applied when the sign-in completes. */
export interface GatewayConnectionDraft {
  connectionId: string;
  createsConnection: boolean;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
}

export interface GatewayOAuthRequestDocument {
  _id: mongoose.Types.ObjectId;
  issuer: string;
  stateHash: string;
  status: "pending" | "exchanging" | "connected" | "failed";
  message?: string;
  userId: string;
  draft: GatewayConnectionDraft;
  metadata: Record<string, unknown>;
  clientId: string;
  redirectUri: string;
  resource: string;
  codeVerifier: EncryptedCredential;
  expiresAt: Date;
}

const oauthRequestSchema = new mongoose.Schema<GatewayOAuthRequestDocument>(
  {
    clientId: {description: "Client ID registered at the upstream", required: true, type: String},
    codeVerifier: {
      _id: false,
      description: "PKCE verifier, AES-256-GCM encrypted",
      required: true,
      type: encryptedField,
    },
    draft: {
      _id: false,
      description: "Connection fields to save once the sign-in completes",
      type: {
        connectionId: {description: "Connection the sign-in creates or updates", type: String},
        createsConnection: {
          description: "Whether the sign-in creates the connection",
          type: Boolean,
        },
        excludeTools: {description: "Remote tool names never offered", type: [String]},
        name: {description: "Display name for admins", type: String},
        prefix: {description: "Prefix added to every tool name", type: String},
        readOnlyTools: {description: "Remote tool names verified as read-only", type: [String]},
        url: {description: "Normalized MCP endpoint URL", type: String},
      },
    },
    expiresAt: {
      description: "When the sign-in request lapses; Mongo removes it after",
      expires: 0,
      required: true,
      type: Date,
    },
    issuer: {description: "Issuer origin that started the sign-in", required: true, type: String},
    message: {description: "Why the sign-in failed, for the admin", type: String},
    metadata: {
      description: "Upstream authorization server metadata",
      type: mongoose.Schema.Types.Mixed,
    },
    redirectUri: {
      description: "Gateway callback sent to the upstream",
      required: true,
      type: String,
    },
    resource: {description: "RFC 8707 resource requested", required: true, type: String},
    stateHash: {
      description: "SHA-256 of the OAuth state parameter",
      index: {unique: true},
      required: true,
      type: String,
    },
    status: {
      description: "pending, exchanging, connected or failed",
      enum: ["pending", "exchanging", "connected", "failed"],
      required: true,
      type: String,
    },
    userId: {description: "Admin who started the sign-in", required: true, type: String},
  },
  {strict: "throw", versionKey: false}
);

export const gatewayOAuthRequestModel = (): mongoose.Model<GatewayOAuthRequestDocument> =>
  (mongoose.models.McpGatewayOAuthRequest as mongoose.Model<GatewayOAuthRequestDocument>) ??
  mongoose.model<GatewayOAuthRequestDocument>("McpGatewayOAuthRequest", oauthRequestSchema);

export interface GatewayUpstreamClientDocument {
  _id: mongoose.Types.ObjectId;
  issuer: string;
  authorizationServer: string;
  redirectUri: string;
  clientId: string;
}

const upstreamClientSchema = new mongoose.Schema<GatewayUpstreamClientDocument>(
  {
    authorizationServer: {
      description: "Issuer of the upstream authorization server",
      required: true,
      type: String,
    },
    clientId: {description: "Client ID the upstream registered", required: true, type: String},
    issuer: {description: "Gateway issuer origin", required: true, type: String},
    redirectUri: {
      description: "Callback the client was registered with",
      required: true,
      type: String,
    },
  },
  {strict: "throw", versionKey: false}
);
upstreamClientSchema.index({authorizationServer: 1, issuer: 1, redirectUri: 1}, {unique: true});
upstreamClientSchema.plugin(createdUpdatedPlugin);

/** One registered client per upstream authorization server, so retries don't hit registration caps. */
export const gatewayUpstreamClientModel = (): mongoose.Model<GatewayUpstreamClientDocument> =>
  (mongoose.models.McpGatewayUpstreamClient as mongoose.Model<GatewayUpstreamClientDocument>) ??
  mongoose.model<GatewayUpstreamClientDocument>("McpGatewayUpstreamClient", upstreamClientSchema);
