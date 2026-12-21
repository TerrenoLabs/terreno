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

export interface StoredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface GatewayConnectionDocument {
  _id: mongoose.Types.ObjectId;
  issuer: string;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
  credential?: EncryptedCredential;
  credentialRevision: number;
  tools: StoredTool[];
  discoveredAt?: Date;
  created: Date;
  updated: Date;
}

const connectionSchema = new mongoose.Schema<GatewayConnectionDocument>(
  {
    credential: {
      _id: false,
      description: "Upstream bearer, AES-256-GCM encrypted with MCP_GATEWAY_CREDENTIAL_KEY",
      select: false,
      type: {
        data: {description: "Ciphertext, base64", type: String},
        iv: {description: "Initialization vector, base64", type: String},
        tag: {description: "GCM authentication tag, base64", type: String},
      },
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
    prefix: {default: "", description: "Prefix added to every tool name", type: String},
    readOnlyTools: {description: "Remote tool names verified as read-only", type: [String]},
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
