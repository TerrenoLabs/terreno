import type {PlanEntry, ProjectFiles} from "./types.js";

/** Plans one whole file: create when absent, skip when identical, conflict when it differs. */
export const planFile = ({
  content,
  path,
  project,
}: {
  content: string;
  path: string;
  project: ProjectFiles;
}): PlanEntry => {
  const existing = project.read(path);
  if (existing === undefined) {
    return {action: "create", content, path};
  }
  if (existing === content) {
    return {action: "skip", content, path, reason: "already up to date"};
  }
  return {action: "conflict", content, path, reason: "exists with different content"};
};

/**
 * Plans appending one line to an existing file. Returns undefined when the file does not exist,
 * so the caller plans nothing for it.
 */
export const planAppendLine = ({
  line,
  path,
  project,
}: {
  line: string;
  path: string;
  project: ProjectFiles;
}): PlanEntry | undefined => {
  const existing = project.read(path);
  if (existing === undefined) {
    return undefined;
  }
  if (existing.split("\n").some((candidate) => candidate.trim() === line)) {
    return {action: "skip", content: existing, path, reason: "already up to date"};
  }
  const base = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  const content = `${base}${line}\n`;
  const lineCount = base.length === 0 ? 0 : base.split("\n").length - 1;
  const diff = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${lineCount === 0 ? 0 : 1},${lineCount} +1,${lineCount + 1} @@`,
    ...base
      .split("\n")
      .slice(0, lineCount)
      .map((existingLine) => ` ${existingLine}`),
    `+${line}`,
    "",
  ].join("\n");
  return {action: "edit", content, diff, path};
};
