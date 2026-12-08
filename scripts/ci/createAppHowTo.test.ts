import {expect, test} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const page = readFileSync(join(import.meta.dir, "..", "..", "docs", "how-to", "create-a-terreno-app.md"), "utf8");

test("the create-an-app how-to starts the app with bun run dev", () => {
  expect(page).toContain("bun run dev");
});

test("the create-an-app how-to no longer carries the replica-set one-liner", () => {
  expect(page).not.toContain("replSetInitiate");
});
