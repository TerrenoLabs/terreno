import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";

// T13: every route in this package is a handler over ctx, with no raw Express routes.
const FILES = ["announcementsApp.ts", "helpRoutes.ts", "releaseImport.ts"];

describe("no raw Express routes", () => {
  it.each(FILES)("%s has no router.* or asyncHandler", (file) => {
    const source = readFileSync(join(__dirname, file), "utf8");
    expect(source).not.toMatch(/\b(?:app|router)\.(?:get|post|put|patch|delete|use)\(/);
    expect(source).not.toContain("asyncHandler");
  });
});
