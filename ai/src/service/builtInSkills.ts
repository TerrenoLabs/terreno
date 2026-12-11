import path from "node:path";
import {logger} from "@terreno/api";
import mongoose from "mongoose";

import {GptSkill} from "../models/gptSkill";
import type {GptSkillFile} from "../types/skills";
import type {OwnedObjectStorage} from "./fileStorage";
import {deleteStoredSkillFiles, storeSkillFiles} from "./skillFiles";
import {parseSkillDirectory, type SkillPackage} from "./skillPackage";

/** Root of the skills shipped with the package; `../../skills` from both `src/service` and `dist/service`. */
const BUILT_IN_SKILLS_ROOT = path.resolve(__dirname, "../../skills");

/**
 * Folders of the built-in artifact skills (`artifact-studio`, `svg-templates`, `characters`),
 * for `seedBuiltInSkills({dirs: BUILT_IN_ARTIFACT_SKILL_DIRS})`.
 */
export const BUILT_IN_ARTIFACT_SKILL_DIRS: string[] = [
  "artifact-studio",
  "svg-templates",
  "characters",
].map((name) => path.join(BUILT_IN_SKILLS_ROOT, name));

export interface SeedBuiltInSkillsOptions {
  /** Skill folders, each holding a `SKILL.md` (with a frontmatter `version`) and reference files. */
  dirs: string[];
  /** Storage for the skills' reference files; required only when a folder has files. */
  fileStorageService?: OwnedObjectStorage;
}

/** Skill names by outcome, in `dirs` order. */
export interface SeedBuiltInSkillsResult {
  created: string[];
  skipped: string[];
  unchanged: string[];
  updated: string[];
}

interface ParsedBuiltInSkill extends SkillPackage {
  dir: string;
  version: string;
}

const folderError = (dir: string, message: string): Error =>
  new Error(`Built-in skill folder "${path.basename(dir)}" (${dir}): ${message}`);

// Every folder is read and checked before anything is written, so one bad folder writes nothing.
const parseAll = async ({
  dirs,
  fileStorageService,
}: SeedBuiltInSkillsOptions): Promise<ParsedBuiltInSkill[]> => {
  const parsed: ParsedBuiltInSkill[] = [];
  const names = new Set<string>();
  for (const dir of dirs) {
    let skill: SkillPackage;
    try {
      skill = await parseSkillDirectory({dir});
    } catch (error) {
      const message = (error as {title?: string}).title ?? String(error);
      throw folderError(dir, message);
    }
    if (!skill.version) {
      throw folderError(dir, "SKILL.md frontmatter needs a version");
    }
    if (names.has(skill.name)) {
      throw folderError(dir, `another folder already defines the skill ${skill.name}`);
    }
    if (skill.files.length && !fileStorageService) {
      throw folderError(dir, "the skill has files but no file storage is configured");
    }
    names.add(skill.name);
    parsed.push({...skill, dir, version: skill.version});
  }
  return parsed;
};

/**
 * Upserts each skill folder as a global, built-in `GptSkill`. A new name is created; a
 * frontmatter `version` change replaces the instructions, description, and files (an admin's
 * `enabled: false` is kept); the same version is left as is. A global skill of the same name that
 * an admin made is skipped with a warning, and skills whose folder is gone are left alone.
 */
export const seedBuiltInSkills = async (
  options: SeedBuiltInSkillsOptions
): Promise<SeedBuiltInSkillsResult> => {
  const {fileStorageService: storage} = options;
  const skills = await parseAll(options);
  const result: SeedBuiltInSkillsResult = {created: [], skipped: [], unchanged: [], updated: []};

  for (const skill of skills) {
    // The partial unique index on (name, scope, userId) allows one live global skill per name.
    const [existing] = await GptSkill.find({name: skill.name, scope: "global"}).limit(1);

    // An admin deleting a built-in skill is a stronger disable: never bring it back.
    if (
      !existing &&
      (await GptSkill.exists({deleted: true, name: skill.name, scope: "global", source: "builtIn"}))
    ) {
      logger.info(`Built-in skill ${skill.name} skipped: an admin deleted it`);
      result.skipped.push(skill.name);
      continue;
    }

    if (existing && existing.source !== "builtIn") {
      logger.warn(
        `Built-in skill ${skill.name} skipped: a global ${existing.source} skill with that name exists`
      );
      result.skipped.push(skill.name);
      continue;
    }

    if (existing && existing.builtInVersion === skill.version) {
      result.unchanged.push(skill.name);
      continue;
    }

    const doc =
      existing ??
      new GptSkill({_id: new mongoose.Types.ObjectId(), name: skill.name, scope: "global"});
    const previousFiles: GptSkillFile[] = existing ? [...existing.files] : [];
    const stored =
      storage && skill.files.length
        ? await storeSkillFiles({files: skill.files, skillId: doc._id, storage})
        : [];
    doc.set({
      builtInVersion: skill.version,
      description: skill.description,
      files: stored,
      instructions: skill.instructions,
      source: "builtIn",
    });
    try {
      await doc.save();
    } catch (error) {
      if (storage) {
        await deleteStoredSkillFiles(storage, stored);
      }
      throw error;
    }
    if (storage && previousFiles.length) {
      await deleteStoredSkillFiles(storage, previousFiles);
    }

    (existing ? result.updated : result.created).push(skill.name);
    logger.info(
      `Built-in skill ${skill.name} ${existing ? "updated" : "created"} (v${skill.version})`
    );
  }

  return result;
};
