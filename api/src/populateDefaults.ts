import type {PopulatePath} from "./populate";

// A populate entry is only safe with an allowlist; empty or blocklist-only fields return every
// other field of the referenced document.
const hasAllowlist = (fields?: string[]): boolean =>
  Boolean(fields?.some((field) => !field.startsWith("-")));

export const findUnsafePopulatePaths = ({
  modelName,
  populatePaths,
}: {
  modelName: string;
  populatePaths?: PopulatePath[];
}): string[] => {
  const unsafe: string[] = [];
  for (const entry of populatePaths ?? []) {
    if (!hasAllowlist(entry.fields)) {
      unsafe.push(`${modelName}.${entry.path}`);
    }
  }
  return unsafe;
};
