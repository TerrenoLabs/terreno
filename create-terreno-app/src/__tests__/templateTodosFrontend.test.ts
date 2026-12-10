import {describe, expect, it} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";

const FRONTEND = resolve(import.meta.dir, "../../template/frontend");
const read = (path: string): string => readFileSync(resolve(FRONTEND, path), "utf8");

describe("template frontend todos wiring", () => {
  const scripts = (): Record<string, string> => JSON.parse(read("package.json")).scripts;

  it("has a sync-sdk script that discovers every synced collection", () => {
    const script = scripts()["sync-sdk"];
    expect(script).toContain("terreno-syncdb-codegen");
    expect(script).toContain("--out ./store/syncDbSdk.ts");
    // An allowlist would leave a generated resource's hooks out after SDK regeneration.
    expect(script).not.toContain("--collections");
  });

  it("keeps the Playwright e2e specs out of the unit test script", () => {
    const script = scripts().test;
    expect(script).toContain("bun test");
    expect(script).not.toContain("e2e");
    expect(script).toContain("./app");
  });

  it("runs both generators from sdk", () => {
    const script = scripts().sdk;
    expect(script).toContain("api-sdk");
    expect(script).toContain("sync-sdk");
  });

  it("commits the generated synced collection hooks", () => {
    expect(existsSync(resolve(FRONTEND, "store/syncDbSdk.ts"))).toBe(true);
    expect(read("store/syncDbSdk.ts")).toContain("SYNC_COLLECTIONS");
    expect(read("store/syncDbSdk.ts")).toContain("todos");
  });

  it("takes SYNC_COLLECTIONS from the generated file instead of an empty list", () => {
    const source = read("store/syncdb.ts");
    expect(source).toContain("syncDbSdk");
    expect(source).not.toMatch(/^export const SYNC_COLLECTIONS: string\[\] = \[\];/m);
  });

  it("tags every interactive element with the documented testIDs", () => {
    const source = read("app/(tabs)/index.tsx");
    for (const id of [
      "todos-screen",
      "todos-title-input",
      "todos-add-button",
      "todos-list",
      "todos-item-",
      "todos-item-checkbox-",
      "todos-item-delete-",
      "todos-empty",
      "todos-loading",
    ]) {
      expect(source).toContain(id);
    }
  });
});
