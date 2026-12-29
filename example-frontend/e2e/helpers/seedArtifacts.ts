/**
 * Seeds the artifact library for the ai-artifacts e2e specs.
 *
 * Generating an artifact needs Nano Banana and Google Cloud Storage, and no spec may call them.
 * Rows therefore go straight into Mongo (as `seedRoastPhotos` and `setUserAdmin` do): artifacts
 * and versions are written as vector (SVG) versions, which need no storage bytes. Users, orgs,
 * memberships, and later share changes go through the API, as a real run would make them.
 *
 * Requirement on the implementation: with the e2e backend's env, `GET /gpt/artifacts` and
 * `POST /gpt/artifacts/:id/render` must answer (storage configured, or SVG-only paths that do
 * not 503). If they 503 in the e2e backend, the implementer must give the e2e backend a stub
 * storage; the specs then pass unchanged.
 *
 * Every helper here returns a `remove` that undoes what it made, so retries start clean.
 */
import {randomUUID} from "node:crypto";
import {type APIRequestContext, request} from "@playwright/test";
import {DateTime} from "luxon";
import {MongoClient, ObjectId} from "mongodb";

import type {E2EUser} from "../fixtures/testUsers";
import {getAdminToken} from "./adminAuth";
import {signUpOrSignInBetterAuth} from "./betterAuthSession";
import {acceptPendingConsentForms} from "./consentForms";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const MONGO_URI = process.env.MONGO_URI ?? "mongodb://127.0.0.1/terreno-e2e";
const FRONTEND_ORIGIN = process.env.FRONTEND_URL ?? "http://localhost:8082";

export type SeedArtifactKind = "image" | "design" | "template" | "character";

export interface ArtifactUser extends E2EUser {
  token: string;
  userId: string;
}

export interface SeedArtifactVersion {
  prompt?: string;
  /** SVG markup of the version. Every seeded version is vector, so it needs no storage. */
  svg: string;
}

export interface SeedArtifactInput {
  access?: Array<{role: "viewer" | "editor"; userId: string}>;
  /** What a character looks like; shown in its viewer. */
  appearance?: string;
  kind: SeedArtifactKind;
  name: string;
  /** Null (the default) is a personal artifact. */
  organizationId?: string | null;
  owner: ArtifactUser;
  /** Versions oldest first. The last one is the artifact's current version. */
  versions: SeedArtifactVersion[];
  /** Template variables, for `kind: "template"`. */
  variables?: Array<{
    default?: string;
    kind: "text" | "color" | "image" | "character";
    label: string;
    name: string;
  }>;
  visibility?: "workspace" | "restricted";
}

export interface SeededArtifact {
  id: string;
  remove: () => Promise<void>;
  versionIds: string[];
}

export interface SeededOrganization {
  orgId: string;
  remove: () => Promise<void>;
}

/** A request context of its own, so no user's session cookie leaks into another's calls. */
export const newArtifactApi = (): Promise<APIRequestContext> =>
  request.newContext({extraHTTPHeaders: {origin: FRONTEND_ORIGIN}});

/** A single `<text>` SVG, so a spec can assert the words it shows. */
export const textSvg = (text: string, fill = "#336699"): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100"><rect width="200" height="100" fill="${fill}"/><text x="10" y="50" fill="#ffffff">${text}</text></svg>`;

/** Signs a fresh user up, accepts their consent forms, and reads their app User id. */
export const createArtifactUser = async (label: string): Promise<ArtifactUser> => {
  const api = await newArtifactApi();
  try {
    const user: E2EUser = {
      email: `e2e-artifacts-${label}-${randomUUID()}@terreno.dev`,
      name: `E2E Artifacts ${label}`,
      password: "ArtifactsPassword123!",
    };
    const token = await signUpOrSignInBetterAuth(api, user);
    await acceptPendingConsentForms(api, token);
    const me = await api.get(`${API_URL}/auth/me`, {headers: {authorization: `Bearer ${token}`}});
    if (!me.ok()) {
      throw new Error(`GET /auth/me answered ${me.status()}`);
    }
    const body = (await me.json()) as {data?: {_id?: string; id?: string}};
    const userId = body.data?._id ?? body.data?.id ?? "";
    if (!userId) {
      throw new Error("The app User was not created");
    }
    return {...user, token, userId};
  } finally {
    await api.dispose();
  }
};

/**
 * Creates an organization and attaches each member through `POST /orgs/:id/members`, as an admin
 * does. `remove` deletes the org and every artifact left in it.
 */
export const createOrganizationWithMembers = async ({
  members,
  name,
}: {
  members: Array<{roleName: "org-admin" | "member"; user: ArtifactUser}>;
  name: string;
}): Promise<SeededOrganization> => {
  const api = await newArtifactApi();
  const adminToken = await getAdminToken(api);
  const headers = {authorization: `Bearer ${adminToken}`};
  const created = await api.post(`${API_URL}/orgs`, {data: {name}, headers});
  if (!created.ok()) {
    throw new Error(`POST /orgs failed with ${created.status()}`);
  }
  const orgId = ((await created.json()) as {data: {_id: string}}).data._id;
  for (const {roleName, user} of members) {
    const attached = await api.post(`${API_URL}/orgs/${orgId}/members`, {
      data: {email: user.email, roleName},
      headers: {...headers, "X-Organization-Id": orgId},
    });
    if (!attached.ok()) {
      throw new Error(`Attaching ${user.email} answered ${attached.status()}`);
    }
  }
  return {
    orgId,
    remove: async (): Promise<void> => {
      const client = new MongoClient(MONGO_URI);
      try {
        await client.connect();
        const artifacts = client.db().collection("artifacts");
        const ids = (await artifacts.find({organizationId: new ObjectId(orgId)}).toArray()).map(
          (row) => row._id
        );
        await client
          .db()
          .collection("artifactversions")
          .deleteMany({artifactId: {$in: ids}});
        await artifacts.deleteMany({organizationId: new ObjectId(orgId)});
      } finally {
        await client.close();
      }
      await api.delete(`${API_URL}/orgs/${orgId}`, {headers}).catch(() => undefined);
      await api.dispose();
    },
  };
};

/**
 * Inserts an artifact and its versions into Mongo. The artifact's `scopeKey` and
 * `currentVersionId` are set the way the model's own validation would set them.
 */
export const seedArtifact = async (input: SeedArtifactInput): Promise<SeededArtifact> => {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    const db = client.db();
    const now = DateTime.now().toJSDate();
    const ownerId = new ObjectId(input.owner.userId);
    const organizationId = input.organizationId ? new ObjectId(input.organizationId) : null;
    const artifactId = new ObjectId();
    const versionIds = input.versions.map(() => new ObjectId());
    await db.collection("artifactversions").insertMany(
      input.versions.map((version, index) => ({
        _id: versionIds[index],
        aiModel: "e2e-seed",
        artifactId,
        characterIds: [],
        created: now,
        createdBy: ownerId,
        deleted: false,
        mimeType: "image/svg+xml",
        modelCalls: 0,
        prompt: version.prompt ?? `Seeded version ${index + 1}`,
        svg: version.svg,
        updated: now,
        version: index + 1,
      }))
    );
    await db.collection("artifacts").insertOne({
      _id: artifactId,
      access: (input.access ?? []).map((entry) => ({
        role: entry.role,
        userId: new ObjectId(entry.userId),
      })),
      ...(input.appearance ? {appearance: input.appearance} : {}),
      created: now,
      currentVersionId: versionIds[versionIds.length - 1],
      deleted: false,
      kind: input.kind,
      name: input.name,
      organizationId,
      ownerId,
      scopeKey: organizationId ? `org:${organizationId}` : `user:${ownerId}`,
      updated: now,
      ...(input.variables ? {variables: input.variables} : {}),
      visibility: input.visibility ?? "workspace",
    });
    return {
      id: artifactId.toString(),
      remove: async (): Promise<void> => {
        const cleanup = new MongoClient(MONGO_URI);
        try {
          await cleanup.connect();
          await cleanup.db().collection("artifactversions").deleteMany({artifactId});
          // Renders of a seeded template are the user's own artifacts and are removed with them.
          await cleanup
            .db()
            .collection("artifacts")
            .deleteMany({$or: [{_id: artifactId}, {sourceTemplateId: artifactId}]});
        } finally {
          await cleanup.close();
        }
      },
      versionIds: versionIds.map(String),
    };
  } finally {
    await client.close();
  }
};

/** Saves the next version of a seeded artifact and makes it current, as revising does. */
export const addArtifactVersion = async ({
  appearance,
  artifactId,
  owner,
  svg,
  version,
}: {
  appearance?: string;
  artifactId: string;
  owner: ArtifactUser;
  svg: string;
  version: number;
}): Promise<string> => {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    const db = client.db();
    const now = DateTime.now().toJSDate();
    const versionId = new ObjectId();
    await db.collection("artifactversions").insertOne({
      _id: versionId,
      aiModel: "e2e-seed",
      artifactId: new ObjectId(artifactId),
      characterIds: [],
      created: now,
      createdBy: new ObjectId(owner.userId),
      deleted: false,
      mimeType: "image/svg+xml",
      modelCalls: 0,
      prompt: `Seeded version ${version}`,
      svg,
      updated: now,
      version,
    });
    await db
      .collection("artifacts")
      .updateOne(
        {_id: new ObjectId(artifactId)},
        {$set: {...(appearance ? {appearance} : {}), currentVersionId: versionId, updated: now}}
      );
    return versionId.toString();
  } finally {
    await client.close();
  }
};

/** Removes every artifact (and version) a user owns, so a retry starts empty. */
export const clearArtifactsOwnedBy = async (user: ArtifactUser): Promise<void> => {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    const owned = client.db().collection("artifacts");
    const ownerId = new ObjectId(user.userId);
    const ids = (await owned.find({ownerId}).toArray()).map((row) => row._id);
    await client
      .db()
      .collection("artifactversions")
      .deleteMany({artifactId: {$in: ids}});
    await owned.deleteMany({ownerId});
  } finally {
    await client.close();
  }
};

/**
 * Replaces an artifact's access list and visibility through `POST /gpt/artifacts/:id/share`,
 * as its owner. Pass `organizationId` for an artifact that lives in an org.
 */
export const shareArtifactAs = async ({
  access = [],
  artifactId,
  organizationId,
  user,
  visibility,
}: {
  access?: Array<{email: string; role: "viewer" | "editor"}>;
  artifactId: string;
  organizationId?: string;
  user: ArtifactUser;
  visibility?: "workspace" | "restricted";
}): Promise<void> => {
  const api = await newArtifactApi();
  try {
    const response = await api.post(`${API_URL}/gpt/artifacts/${artifactId}/share`, {
      data: {access, ...(visibility ? {visibility} : {})},
      headers: {
        authorization: `Bearer ${user.token}`,
        ...(organizationId ? {"X-Organization-Id": organizationId} : {}),
      },
    });
    if (!response.ok()) {
      throw new Error(`POST /gpt/artifacts/${artifactId}/share failed with ${response.status()}`);
    }
  } finally {
    await api.dispose();
  }
};
