import {randomUUID} from "node:crypto";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {APIError} from "../errors";
import {createdUpdatedPlugin, findExactlyOne, findOneOrNone} from "../plugins";
import type {
  McpOAuthClientDocument,
  McpOAuthClientModel,
  McpOAuthConfidentialClientOptions,
  McpOAuthMetadataDocumentClient,
} from "../types/mcpOAuth";
import {generateMcpOAuthSecret, hashMcpOAuthSecret, McpOAuthToken} from "./mcpOAuthToken";

const mcpOAuthClientSchema = new mongoose.Schema<McpOAuthClientDocument, McpOAuthClientModel>(
  {
    clientId: {
      description: "Public OAuth client identifier",
      required: true,
      type: String,
      unique: true,
    },
    clientName: {
      description: "Human-readable client name shown on the consent screen",
      trim: true,
      type: String,
    },
    clientSecretHash: {
      description: "SHA-256 hash of the confidential client secret. Unset for public clients",
      type: String,
    },
    dynamicallyRegistered: {
      description: "True for a client created by POST /oauth/register. Counts toward its caps",
      type: Boolean,
    },
    grantTypes: {
      description: "OAuth grant types the client may use",
      type: [String],
    },
    redirectUris: {
      description:
        "Registered redirect URIs. Loopback hosts (localhost, 127.0.0.1, [::1]) match any port; every other URI must match exactly",
      type: [String],
    },
    responseTypes: {
      description: "OAuth response types the client may request",
      type: [String],
    },
    revokedAt: {
      description: "When the client was revoked. A revoked client cannot take new grants",
      type: Date,
    },
    scope: {
      description: "Space-separated scopes the client registered for",
      type: String,
    },
    tokenEndpointAuthMethod: {
      description:
        "How the client authenticates at the token endpoint. none is a public client; client_secret_basic and client_secret_post are confidential",
      enum: ["none", "client_secret_basic", "client_secret_post"],
      type: String,
    },
    userId: {
      description: "User a client_credentials token acts as",
      ref: "User",
      type: mongoose.Schema.Types.ObjectId,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

mcpOAuthClientSchema.plugin(createdUpdatedPlugin);
mcpOAuthClientSchema.plugin(findOneOrNone);
mcpOAuthClientSchema.plugin(findExactlyOne);

const revokeTokensForClient = async (clientId: string | undefined): Promise<void> => {
  if (!clientId) {
    return;
  }
  await McpOAuthToken.revokeClient(clientId);
};

mcpOAuthClientSchema.pre("deleteOne", {document: true, query: false}, async function () {
  await revokeTokensForClient(this.clientId);
});

mcpOAuthClientSchema.pre("deleteOne", {document: false, query: true}, async function () {
  // deleteOne removes one document. Pin that document so its tokens are the ones revoked.
  const [existing] = await this.model.find(this.getFilter()).limit(1).select({_id: 1, clientId: 1});
  if (!existing) {
    return;
  }
  this.setQuery({_id: existing._id});
  await revokeTokensForClient(existing.clientId);
});

mcpOAuthClientSchema.pre("findOneAndDelete", async function () {
  const [existing] = await this.model.find(this.getFilter()).limit(1).select({_id: 1, clientId: 1});
  if (!existing) {
    return;
  }
  this.setQuery({_id: existing._id});
  await revokeTokensForClient(existing.clientId);
});

mcpOAuthClientSchema.pre("deleteMany", async function () {
  const clients = await this.model.find(this.getFilter()).select({clientId: 1});
  for (const client of clients) {
    await revokeTokensForClient(client.clientId);
  }
});

const UPSERT_ATTEMPTS = 3;

mcpOAuthClientSchema.statics = {
  ...mcpOAuthClientSchema.statics,
  async issueConfidential(
    this: McpOAuthClientModel,
    options: McpOAuthConfidentialClientOptions
  ): Promise<{client: McpOAuthClientDocument; clientSecret: string}> {
    const clientSecret = generateMcpOAuthSecret("mcpcs_");
    const client = await this.create({
      clientId: options.clientId ?? randomUUID(),
      clientName: options.clientName,
      clientSecretHash: hashMcpOAuthSecret(clientSecret),
      grantTypes: ["client_credentials"],
      redirectUris: [],
      responseTypes: [],
      scope: options.scope,
      tokenEndpointAuthMethod: options.tokenEndpointAuthMethod,
      userId: new mongoose.Types.ObjectId(String(options.userId)),
    });
    return {client, clientSecret};
  },
  async revoke(
    this: McpOAuthClientModel,
    clientId: string
  ): Promise<McpOAuthClientDocument | null> {
    await this.updateOne(
      {clientId, revokedAt: {$exists: false}},
      {$set: {revokedAt: DateTime.now().toJSDate()}}
    );
    await McpOAuthToken.revokeClient(clientId);
    return this.findOneOrNone({clientId});
  },
  async upsertFromMetadataDocument(
    this: McpOAuthClientModel,
    document: McpOAuthMetadataDocumentClient
  ): Promise<McpOAuthClientDocument | null> {
    const now = DateTime.now().toJSDate();
    const upsert = (): Promise<McpOAuthClientDocument | null> =>
      // The filter excludes a revoked row, so an insert collides with it on the unique clientId
      // instead of reviving it.
      this.findOneAndUpdate(
        {clientId: document.clientId, revokedAt: {$exists: false}},
        {
          $set: {
            ...(document.clientName ? {clientName: document.clientName} : {}),
            grantTypes: ["authorization_code", "refresh_token"],
            redirectUris: document.redirectUris,
            responseTypes: ["code"],
            tokenEndpointAuthMethod: "none",
            updated: now,
          },
          $setOnInsert: {created: now},
          $unset: {
            ...(document.clientName ? {} : {clientName: ""}),
            clientSecretHash: "",
            userId: "",
          },
        },
        {returnDocument: "after", upsert: true}
      );
    // A duplicate key means another row holds this clientId: either a revoked client, which is
    // refused, or a live one a concurrent first-time upsert just inserted, which the retry then
    // matches and updates.
    for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt += 1) {
      try {
        return await upsert();
      } catch (error) {
        if ((error as {code?: number}).code !== 11000) {
          throw error;
        }
      }
      const existing = await this.findOneOrNone({clientId: document.clientId});
      if (existing?.revokedAt) {
        return null;
      }
    }
    throw new APIError({
      detail: `Could not store the client metadata document for ${document.clientId}`,
      status: 503,
      title: "Client registration is busy, try again",
    });
  },
};

export const McpOAuthClient =
  (mongoose.models.TerrenoMcpOAuthClient as McpOAuthClientModel | undefined) ??
  mongoose.model<McpOAuthClientDocument, McpOAuthClientModel>(
    "TerrenoMcpOAuthClient",
    mcpOAuthClientSchema,
    "mcpoauthclients"
  );
