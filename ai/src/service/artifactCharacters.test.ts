import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {APIError, Membership, Organization} from "@terreno/api";
import {registerGcsMock} from "@terreno/test";
import mongoose from "mongoose";

import {ArtifactVersion} from "../models/artifactVersion";
import {ensureTestUsers} from "../tests/helpers";

const gcs = registerGcsMock();

type ResolveCharacters = typeof import("./artifactCharacters.js").resolveCharacters;
let resolveCharacters: ResolveCharacters;
let FileStorageService: typeof import("./fileStorage.js").FileStorageService;

const oid = (): mongoose.Types.ObjectId => new mongoose.Types.ObjectId();

// A PNG signature plus a distinguishing tail, so byte equality means "the stored object".
const pngBytes = (tag: string): Buffer =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);

interface Person {
  _id: mongoose.Types.ObjectId;
  id: string;
}
const person = (): Person => {
  const _id = oid();
  return {_id, id: String(_id)};
};

describe("resolveCharacters", () => {
  const me = person();
  const other = person();
  let orgId: mongoose.Types.ObjectId;
  let otherOrgId: mongoose.Types.ObjectId;
  let storage: InstanceType<typeof FileStorageService>;

  beforeAll(async () => {
    await ensureTestUsers();
    ({FileStorageService} = await import("./fileStorage.js"));
  });

  beforeEach(async () => {
    gcs.reset();
    storage = new FileStorageService({bucketName: "test-bucket"});
    for (const name of ["artifacts", "artifactversions", "organizations", "memberships"]) {
      await mongoose.connection.collection(name).deleteMany({});
    }
    const org = await Organization.create({name: "Org A", ownerId: other._id});
    const otherOrg = await Organization.create({name: "Org B", ownerId: other._id});
    orgId = org._id as mongoose.Types.ObjectId;
    otherOrgId = otherOrg._id as mongoose.Types.ObjectId;
    await Membership.create({organizationId: orgId, roleName: "member", userId: me._id});
    await Membership.create({organizationId: orgId, roleName: "member", userId: other._id});
    await Membership.create({organizationId: otherOrgId, roleName: "member", userId: other._id});
  });

  // Assumption: `appearance` lives on the Artifact. Inserted raw so the seed doesn't depend on
  // the schema having the field yet.
  const seed = async ({
    appearance = "",
    kind = "character",
    name,
    organizationId = orgId as mongoose.Types.ObjectId | null,
    ownerId = me._id,
    visibility = "workspace",
    access = [] as {role: string; userId: mongoose.Types.ObjectId}[],
    bytes = pngBytes(name),
  }: {
    access?: {role: string; userId: mongoose.Types.ObjectId}[];
    appearance?: string;
    bytes?: Buffer;
    kind?: string;
    name: string;
    organizationId?: mongoose.Types.ObjectId | null;
    ownerId?: mongoose.Types.ObjectId;
    visibility?: string;
  }): Promise<string> => {
    const _id = oid();
    const gcsKey = `artifacts/${String(_id)}/v1.png`;
    await storage.storeObject({buffer: bytes, filename: "v1.png", gcsKey, mimeType: "image/png"});
    const version = await ArtifactVersion.create({
      aiModel: "test-model",
      artifactId: _id,
      createdBy: ownerId,
      gcsKey,
      mimeType: "image/png",
      prompt: "seed",
      version: 1,
    });
    await mongoose.connection.collection("artifacts").insertOne({
      _id,
      access,
      appearance: appearance || `look of ${name}`,
      created: new Date(),
      currentVersionId: version._id,
      deleted: false,
      kind,
      name,
      organizationId,
      ownerId,
      scopeKey: organizationId ? `org:${String(organizationId)}` : `user:${String(ownerId)}`,
      updated: new Date(),
      visibility,
    });
    return String(_id);
  };

  // Assumption: callers may pass `fileStorageService` to download reference bytes.
  const run = async (
    args: {names?: string[]; organizationId?: mongoose.Types.ObjectId | null; prompt?: string},
    extra: {existingReferenceCount?: number; maxReferences?: number} = {}
  ): ReturnType<ResolveCharacters> => {
    ({resolveCharacters} = await import("./artifactCharacters.js"));
    return resolveCharacters({
      fileStorageService: storage,
      names: [],
      organizationId: orgId,
      prompt: "",
      user: me,
      ...args,
      ...extra,
    } as never);
  };

  it('resolves @Maya and @"Sam Lee" in mention order with the addendum', async () => {
    const samId = await seed({appearance: "tall, red scarf", name: "Sam Lee"});
    const mayaId = await seed({appearance: "short, green coat", name: "Maya"});
    const result = await run({prompt: 'poster with @Maya and @"Sam Lee"'});
    expect(result.characters.map((c) => c.name)).toEqual(["Maya", "Sam Lee"]);
    expect(result.characters.map((c) => c.artifactId)).toEqual([mayaId, samId]);
    expect(result.promptAddendum).toBe(
      "Characters:\n- Maya: short, green coat\n- Sam Lee: tall, red scarf"
    );
    expect(result.unknown).toEqual([]);
  });

  it("matches @maya to Maya case-insensitively", async () => {
    await seed({name: "Maya"});
    const result = await run({prompt: "draw @maya"});
    expect(result.characters.map((c) => c.name)).toEqual(["Maya"]);
  });

  it("dedupes names and mentions, keeping first-seen order", async () => {
    await seed({name: "Maya"});
    await seed({name: "Sam Lee"});
    const result = await run({
      names: ["Sam Lee", "maya"],
      prompt: 'with @Maya, @"sam lee" and @Maya again',
    });
    expect(result.characters.map((c) => c.name)).toEqual(["Sam Lee", "Maya"]);
    expect(result.promptAddendum.match(/- Maya:/g)).toHaveLength(1);
  });

  it("resolves explicit names without any mention in the prompt", async () => {
    await seed({name: "Maya"});
    const result = await run({names: ["Maya"], prompt: "a poster"});
    expect(result.characters.map((c) => c.name)).toEqual(["Maya"]);
  });

  it("returns the stored PNG bytes and image/png as the reference", async () => {
    const bytes = pngBytes("maya-unique");
    await seed({bytes, name: "Maya"});
    const result = await run({prompt: "@Maya"});
    expect(result.characters[0].reference.mimeType).toBe("image/png");
    expect(Buffer.from(result.characters[0].reference.bytes).equals(bytes)).toBe(true);
  });

  it("reports a character in another org as unknown", async () => {
    await seed({name: "Maya", organizationId: otherOrgId, ownerId: other._id});
    const result = await run({prompt: "@Maya"});
    expect(result.characters).toEqual([]);
    expect(result.unknown).toEqual(["Maya"]);
    expect(result.promptAddendum).toBe("");
  });

  it("reports a restricted character without access as unknown", async () => {
    await seed({name: "Maya", ownerId: other._id, visibility: "restricted"});
    const result = await run({prompt: "@Maya"});
    expect(result.characters).toEqual([]);
    expect(result.unknown).toEqual(["Maya"]);
  });

  it("resolves a restricted character the user was granted access to", async () => {
    await seed({
      access: [{role: "viewer", userId: me._id}],
      name: "Maya",
      ownerId: other._id,
      visibility: "restricted",
    });
    const result = await run({prompt: "@Maya"});
    expect(result.characters.map((c) => c.name)).toEqual(["Maya"]);
  });

  it("splits resolved and unknown names", async () => {
    await seed({name: "Maya"});
    const result = await run({names: ["Zed"], prompt: "@Maya"});
    expect(result.characters.map((c) => c.name)).toEqual(["Maya"]);
    expect(result.unknown).toEqual(["Zed"]);
  });

  it("does not resolve a non-character artifact named Maya", async () => {
    await seed({kind: "image", name: "Maya"});
    const result = await run({prompt: "@Maya"});
    expect(result.characters).toEqual([]);
    expect(result.unknown).toEqual(["Maya"]);
  });

  it("throws 400 'Too many references (max 4)' for five characters", async () => {
    const names = ["A1", "B2", "C3", "D4", "E5"];
    for (const name of names) {
      await seed({name});
    }
    const error = await run({names}).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).status).toBe(400);
    expect((error as APIError).title).toBe("Too many references (max 4)");
  });

  it("allows exactly four characters", async () => {
    const names = ["A1", "B2", "C3", "D4"];
    for (const name of names) {
      await seed({name});
    }
    const result = await run({names});
    expect(result.characters).toHaveLength(4);
  });

  it("honors maxReferences", async () => {
    await seed({name: "Maya"});
    await seed({name: "Sam Lee"});
    const error = await run({names: ["Maya", "Sam Lee"]}, {maxReferences: 1}).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).status).toBe(400);
    expect((error as APIError).title).toBe("Too many references (max 1)");
  });

  it("counts explicit references toward the shared limit", async () => {
    await seed({name: "Maya"});
    await seed({name: "Sam Lee"});
    const error = await run({names: ["Maya", "Sam Lee"]}, {existingReferenceCount: 3}).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).status).toBe(400);
    expect((error as APIError).title).toBe("Too many references (max 4)");
    const result = await run({names: ["Maya", "Sam Lee"]}, {existingReferenceCount: 2});
    expect(result.characters).toHaveLength(2);
  });

  it("finds no characters and no unknown in 'email me @ noon'", async () => {
    await seed({name: "Maya"});
    const result = await run({prompt: "email me @ noon"});
    expect(result.characters).toEqual([]);
    expect(result.unknown).toEqual([]);
    expect(result.promptAddendum).toBe("");
  });

  it("ignores the @ in an email address", async () => {
    const result = await run({prompt: "mail bob@example.com please"});
    expect(result.characters).toEqual([]);
    expect(result.unknown).toEqual([]);
  });

  describe("personal scope (organizationId null)", () => {
    it("resolves the user's own personal character", async () => {
      await seed({name: "Maya", organizationId: null});
      const result = await run({organizationId: null, prompt: "@Maya"});
      expect(result.characters.map((c) => c.name)).toEqual(["Maya"]);
    });

    it("does not resolve another user's personal character", async () => {
      await seed({name: "Maya", organizationId: null, ownerId: other._id, visibility: "workspace"});
      const result = await run({organizationId: null, prompt: "@Maya"});
      expect(result.characters).toEqual([]);
      expect(result.unknown).toEqual(["Maya"]);
    });

    it("does not resolve an org character", async () => {
      await seed({name: "Maya"});
      const result = await run({organizationId: null, prompt: "@Maya"});
      expect(result.characters).toEqual([]);
      expect(result.unknown).toEqual(["Maya"]);
    });

    it("does not resolve a personal character inside an org scope", async () => {
      await seed({name: "Maya", organizationId: null});
      const result = await run({prompt: "@Maya"});
      expect(result.characters).toEqual([]);
      expect(result.unknown).toEqual(["Maya"]);
    });
  });
});

describe("parseCharacterMentions", () => {
  it("keeps non-ASCII letters in an @Name mention", async () => {
    const {parseCharacterMentions} = await import("./artifactCharacters.js");
    expect(parseCharacterMentions("poster with @Zoë and @José")).toEqual(["Zoë", "José"]);
  });
});
