import {logger} from "@terreno/api";
import type mongoose from "mongoose";

import type {GptSkillFile} from "../types/skills";
import type {OwnedObjectStorage} from "./fileStorage";
import type {SkillPackageFile} from "./skillPackage";

/** Deletes stored skill files, logging (not throwing) when one fails. */
export const deleteStoredSkillFiles = async (
  storage: OwnedObjectStorage,
  files: GptSkillFile[]
): Promise<void> => {
  for (const file of files) {
    try {
      await storage.delete(file.gcsKey);
    } catch (error) {
      logger.warn(`Failed to delete skill file ${file.gcsKey}: ${String(error)}`);
    }
  }
};

/**
 * Stores a skill's package files under `skills/<skillId>`. No `FileAttachment` is made: the skill
 * owns these objects, so `/files` can't delete them. When one store fails, the files already
 * stored are deleted and the error is rethrown.
 */
export const storeSkillFiles = async ({
  files,
  skillId,
  storage,
  userId,
}: {
  files: SkillPackageFile[];
  skillId: mongoose.Types.ObjectId;
  storage: OwnedObjectStorage;
  /** The uploader; omitted for system-owned (built-in) skills. */
  userId?: mongoose.Types.ObjectId;
}): Promise<GptSkillFile[]> => {
  const stored: GptSkillFile[] = [];
  try {
    for (const file of files) {
      const result = await storage.storeObject({
        buffer: Buffer.from(file.data),
        filename: file.filename,
        keyPrefix: `skills/${skillId}`,
        mimeType: file.mimeType,
        userId,
      });
      stored.push({
        filename: file.filename,
        gcsKey: result.gcsKey,
        mimeType: file.mimeType,
        size: file.data.length,
      });
    }
  } catch (error) {
    await deleteStoredSkillFiles(storage, stored);
    throw error;
  }
  return stored;
};
