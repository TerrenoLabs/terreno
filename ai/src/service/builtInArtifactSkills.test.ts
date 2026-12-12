import {beforeEach, describe, expect, it} from "bun:test";
import {readdirSync, readFileSync} from "node:fs";
import path from "node:path";
import {registerGcsMock} from "@terreno/test";

import {GptSkill} from "../models/gptSkill";
import {FileStorageService} from "./fileStorage";

/** The tools `createArtifactTools` registers; artifactTools.test.ts pins the same names. */
const ARTIFACT_TOOL_NAMES = [
  "create_artifact",
  "create_character",
  "list_artifacts",
  "render_template",
  "revise_artifact",
];

const gcs = registerGcsMock();

const EXPECTED_SKILLS = ["artifact-studio", "characters", "svg-templates"];
const SKILLS_ROOT = path.resolve(__dirname, "../../skills");

const loadDirs = async (): Promise<string[]> => {
  const mod = (await import("../index.js")) as {BUILT_IN_ARTIFACT_SKILL_DIRS?: string[]};
  expect(mod.BUILT_IN_ARTIFACT_SKILL_DIRS).toBeDefined();
  return mod.BUILT_IN_ARTIFACT_SKILL_DIRS as string[];
};

const readSkill = (folder: string): string =>
  readFileSync(path.join(SKILLS_ROOT, folder, "SKILL.md"), "utf8");

const frontmatterOf = (text: string): Record<string, string> => {
  const match = text.match(/^---\n([\s\S]*?)\n---/);
  const out: Record<string, string> = {};
  for (const line of (match?.[1] ?? "").split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      out[line.slice(0, idx).trim()] = line
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
    }
  }
  return out;
};

describe("built-in artifact skills", () => {
  beforeEach(async () => {
    gcs.reset();
    await GptSkill.deleteMany({});
  });

  it("seeding the exported dirs creates exactly the three global built-in skills", async () => {
    const dirs = await loadDirs();
    const {seedBuiltInSkills} = await import("./builtInSkills.js");
    const storage = new FileStorageService({bucketName: "test-bucket"});

    const result = await seedBuiltInSkills({dirs, fileStorageService: storage});

    expect([...result.created].sort()).toEqual(EXPECTED_SKILLS);
    const skills = await GptSkill.find({});
    expect(skills.map((s) => s.name).sort()).toEqual(EXPECTED_SKILLS);
    for (const skill of skills) {
      expect(skill.scope).toBe("global");
      expect(skill.source).toBe("builtIn");
    }
  });

  it("ships the skills folders on disk", () => {
    expect(readdirSync(SKILLS_ROOT).sort()).toEqual(EXPECTED_SKILLS);
  });

  for (const folder of EXPECTED_SKILLS) {
    it(`${folder}: frontmatter name equals the folder and has a version`, () => {
      const fm = frontmatterOf(readSkill(folder));
      expect(fm.name).toBe(folder);
      expect(fm.version).toBeTruthy();
    });

    it(`${folder}: every backticked tool-like name is a T7 artifact tool`, () => {
      const known = new Set<string>(ARTIFACT_TOOL_NAMES);
      const mentioned = [...readSkill(folder).matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1]);
      expect(mentioned.length).toBeGreaterThan(0);
      for (const name of mentioned) {
        expect(known.has(name)).toBe(true);
      }
    });
  }

  it("the svg-templates example template parses with no issues and a variable", async () => {
    const {parseSvgTemplate} = await import("./svgTemplates.js");
    const svg = readFileSync(
      path.join(SKILLS_ROOT, "svg-templates", "example-template.svg"),
      "utf8"
    );
    const parsed = parseSvgTemplate(svg);
    expect(parsed.issues).toEqual([]);
    expect(parsed.variables.length).toBeGreaterThanOrEqual(1);
  });

  // The package has no `files` list, so npm publishes every file git doesn't ignore: check that
  // `skills/` is neither left out of a `files` list nor ignored.
  it("publishes ai/skills with the package", () => {
    const packageRoot = path.resolve(__dirname, "../..");
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    if (pkg.files !== undefined) {
      expect(pkg.files).toContain("skills");
    }
    const ignored = Bun.spawnSync(["git", "check-ignore", "skills/artifact-studio/SKILL.md"], {
      cwd: packageRoot,
    });
    expect(ignored.exitCode).toBe(1);
  });
});
