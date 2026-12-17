import {mkdir, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import type {ApplyResourcePlanArgs} from "./types.js";

/**
 * Writes `create` and `edit` entries, and `conflict` entries only with `force`. Writes nothing at
 * all when a conflict exists without `force`.
 */
export const applyResourcePlan = async ({
  force,
  plan,
  root,
}: ApplyResourcePlanArgs): Promise<{written: string[]}> => {
  const conflicts = plan.entries.filter((entry) => entry.action === "conflict");
  if (conflicts.length > 0 && !force) {
    throw new Error(
      `Refusing to overwrite ${conflicts.length} file(s): ${conflicts
        .map((entry) => entry.path)
        .join(", ")}`
    );
  }
  const written: string[] = [];
  for (const entry of plan.entries) {
    const isWritable =
      entry.action === "create" || entry.action === "edit" || entry.action === "conflict";
    if (!isWritable || entry.content === undefined) {
      continue;
    }
    const target = join(root, entry.path);
    await mkdir(dirname(target), {recursive: true});
    await writeFile(target, entry.content);
    written.push(entry.path);
  }
  return {written};
};
