import {afterAll, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {logger} from "@terreno/api";
import {registerGcsMock} from "@terreno/test";

import {GptSkill} from "../models/gptSkill";
import {FileStorageService} from "./fileStorage";

// In-memory @google-cloud/storage, so the real FileStorageService stores skill files.
const gcs = registerGcsMock();

const importSeeder = async () => await import("./builtInSkills.js");

let root: string;

const writeSkill = ({
  body = "# Steps\nDo the thing.",
  extraFiles = {},
  folder,
  frontmatter,
}: {
  body?: string;
  extraFiles?: Record<string, string>;
  folder: string;
  frontmatter: string | null;
}): string => {
  const dir = path.join(root, folder);
  mkdirSync(dir, {recursive: true});
  const text = frontmatter === null ? body : `---\n${frontmatter}\n---\n${body}`;
  writeFileSync(path.join(dir, "SKILL.md"), text);
  for (const [name, content] of Object.entries(extraFiles)) {
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
};

const fm = (name: string, version: string): string =>
  `name: ${name}\ndescription: Use for ${name}\nversion: "${version}"`;

describe("seedBuiltInSkills", () => {
  let storage: FileStorageService;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "built-in-skills-"));
  });

  afterAll(() => {
    rmSync(root, {force: true, recursive: true});
  });

  beforeEach(async () => {
    gcs.reset();
    rmSync(root, {force: true, recursive: true});
    mkdirSync(root, {recursive: true});
    await GptSkill.deleteMany({});
    storage = new FileStorageService({bucketName: "test-bucket"});
  });

  it("creates both skills as built-in global skills and stores their files", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({
      extraFiles: {"ref.txt": "reference"},
      folder: "alpha",
      frontmatter: fm("alpha", "1"),
    });
    const b = writeSkill({folder: "beta", frontmatter: fm("beta", "1")});

    const result = await seedBuiltInSkills({dirs: [a, b], fileStorageService: storage});

    expect(result).toEqual({created: ["alpha", "beta"], skipped: [], unchanged: [], updated: []});
    const alpha = await GptSkill.findOne({name: "alpha"});
    expect(alpha?.scope).toBe("global");
    expect(alpha?.source).toBe("builtIn");
    expect(alpha?.builtInVersion).toBe("1");
    expect(alpha?.enabled).toBe(true);
    expect(alpha?.instructions).toContain("Do the thing.");
    expect(alpha?.files.map((f) => f.filename)).toEqual(["ref.txt"]);
    expect(gcs.listObjects()).toEqual([`test-bucket/${alpha?.files[0].gcsKey}`]);
    const beta = await GptSkill.findOne({name: "beta"});
    expect(beta?.source).toBe("builtIn");
    expect(beta?.files).toHaveLength(0);
  });

  it("reports both unchanged on a second run with the same versions", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({folder: "alpha", frontmatter: fm("alpha", "1")});
    const b = writeSkill({folder: "beta", frontmatter: fm("beta", "1")});
    await seedBuiltInSkills({dirs: [a, b], fileStorageService: storage});

    const result = await seedBuiltInSkills({dirs: [a, b], fileStorageService: storage});

    expect(result).toEqual({created: [], skipped: [], unchanged: ["alpha", "beta"], updated: []});
    expect(await GptSkill.countDocuments({})).toBe(2);
  });

  it("updates instructions on a version bump but keeps an admin-disabled skill disabled", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({folder: "alpha", frontmatter: fm("alpha", "1")});
    await seedBuiltInSkills({dirs: [a], fileStorageService: storage});
    await GptSkill.updateOne({name: "alpha"}, {enabled: false});

    writeSkill({body: "# New steps", folder: "alpha", frontmatter: fm("alpha", "2")});
    const result = await seedBuiltInSkills({dirs: [a], fileStorageService: storage});

    expect(result.updated).toEqual(["alpha"]);
    const alpha = await GptSkill.findOne({name: "alpha"});
    expect(alpha?.enabled).toBe(false);
    expect(alpha?.instructions).toBe("# New steps");
    expect(alpha?.builtInVersion).toBe("2");
  });

  it("replaces stored files on a version bump", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({
      extraFiles: {"ref.txt": "one"},
      folder: "alpha",
      frontmatter: fm("alpha", "1"),
    });
    await seedBuiltInSkills({dirs: [a], fileStorageService: storage});

    writeSkill({
      extraFiles: {"ref.txt": "two"},
      folder: "alpha",
      frontmatter: fm("alpha", "2"),
    });
    await seedBuiltInSkills({dirs: [a], fileStorageService: storage});

    const alpha = await GptSkill.findOne({name: "alpha"});
    expect(alpha?.files).toHaveLength(1);
    expect(gcs.listObjects()).toHaveLength(1);
    expect(gcs.listObjects()).toEqual([`test-bucket/${alpha?.files[0].gcsKey}`]);
    expect(await storage.download(alpha?.files[0].gcsKey ?? "")).toEqual(Buffer.from("two"));
  });

  it("throws naming the folder for a SKILL.md without frontmatter and writes nothing for it", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const bad = writeSkill({
      extraFiles: {"ref.txt": "x"},
      folder: "broken-one",
      frontmatter: null,
    });

    await expect(seedBuiltInSkills({dirs: [bad], fileStorageService: storage})).rejects.toThrow(
      /broken-one/
    );
    expect(await GptSkill.countDocuments({})).toBe(0);
    expect(gcs.listObjects()).toEqual([]);
  });

  it("throws naming the folder for a SKILL.md without a name and writes nothing for it", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const bad = writeSkill({
      extraFiles: {"ref.txt": "x"},
      folder: "nameless",
      frontmatter: 'description: no name here\nversion: "1"',
    });

    await expect(seedBuiltInSkills({dirs: [bad], fileStorageService: storage})).rejects.toThrow(
      /nameless/
    );
    expect(await GptSkill.countDocuments({})).toBe(0);
    expect(gcs.listObjects()).toEqual([]);
  });

  it("throws before writing anything for a valid dir listed ahead of a malformed one", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const good = writeSkill({folder: "good", frontmatter: fm("good", "1")});
    const bad = writeSkill({folder: "bad-folder", frontmatter: null});

    await expect(
      seedBuiltInSkills({dirs: [good, bad], fileStorageService: storage})
    ).rejects.toThrow(/bad-folder/);
    expect(await GptSkill.countDocuments({})).toBe(0);
  });

  it("skips an admin-made global skill of the same name, leaves it unchanged and warns", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    await GptSkill.create({
      description: "Admin version",
      instructions: "admin wrote this",
      name: "characters",
      scope: "global",
    });
    const dir = writeSkill({folder: "characters", frontmatter: fm("characters", "1")});
    const warn = spyOn(logger, "warn").mockImplementation((() => {}) as never);

    try {
      const result = await seedBuiltInSkills({dirs: [dir], fileStorageService: storage});

      expect(result).toEqual({created: [], skipped: ["characters"], unchanged: [], updated: []});
      const doc = await GptSkill.findOne({name: "characters"});
      expect(doc?.instructions).toBe("admin wrote this");
      expect(doc?.source).toBe("admin");
      expect(await GptSkill.countDocuments({})).toBe(1);
      expect(warn.mock.calls.some((call) => String(call[0]).includes("characters"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("defaults source by scope for rows saved without one", async () => {
    await GptSkill.collection.insertMany([
      {
        deleted: false,
        description: "d",
        files: [],
        instructions: "i",
        name: "legacy-global",
        scope: "global",
      },
      {
        deleted: false,
        description: "d",
        files: [],
        instructions: "i",
        name: "legacy-user",
        scope: "user",
        userId: new (await import("mongoose")).default.Types.ObjectId(),
      },
    ]);

    expect((await GptSkill.findOne({name: "legacy-global"}))?.source).toBe("admin");
    expect((await GptSkill.findOne({name: "legacy-user"}))?.source).toBe("user");
  });

  it("leaves a skill whose folder was removed between runs alone", async () => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({folder: "alpha", frontmatter: fm("alpha", "1")});
    const b = writeSkill({folder: "beta", frontmatter: fm("beta", "1")});
    await seedBuiltInSkills({dirs: [a, b], fileStorageService: storage});

    const result = await seedBuiltInSkills({dirs: [a], fileStorageService: storage});

    expect(result).toEqual({created: [], skipped: [], unchanged: ["alpha"], updated: []});
    const beta = await GptSkill.findOne({name: "beta"});
    expect(beta?.deleted).toBe(false);
    expect(beta?.enabled).toBe(true);
  });
  it.each([
    ["same version", "1"],
    ["bumped version", "2"],
  ])("does not recreate a soft-deleted built-in skill (%s)", async (_label, version) => {
    const {seedBuiltInSkills} = await importSeeder();
    const a = writeSkill({folder: "alpha", frontmatter: fm("alpha", "1")});
    await seedBuiltInSkills({dirs: [a], fileStorageService: storage});
    await GptSkill.updateOne({name: "alpha"}, {deleted: true});

    writeSkill({folder: "alpha", frontmatter: fm("alpha", version)});
    const result = await seedBuiltInSkills({dirs: [a], fileStorageService: storage});

    expect(result.skipped).toEqual(["alpha"]);
    expect(result.created).toEqual([]);
    expect(await GptSkill.countDocuments({deleted: {$ne: true}, name: "alpha"})).toBe(0);
  });
});
