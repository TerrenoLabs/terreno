import {describe, expect, test} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");

describe("example stack runs under secureDefaults enforce", () => {
  test(".env.example sets TERRENO_SECURE_DEFAULTS=enforce", () => {
    expect(read("example-backend/.env.example")).toMatch(/^TERRENO_SECURE_DEFAULTS=enforce$/m);
  });

  test("Playwright backend env sets TERRENO_SECURE_DEFAULTS to enforce", () => {
    expect(read("example-frontend/playwright.config.ts")).toMatch(
      /TERRENO_SECURE_DEFAULTS:\s*"enforce"/
    );
  });

  test("example server sets profileWritableFields", () => {
    expect(read("example-backend/src/server.ts")).toMatch(/profileWritableFields:\s*\[/);
  });

  test("profileWritableFields covers every field the example profile screen sends", () => {
    const list =
      read("example-backend/src/server.ts").match(/profileWritableFields:\s*\[([^\]]*)\]/)?.[1] ??
      "";
    const allowed = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const screen = read("example-frontend/app/(tabs)/profile.tsx");
    const sent = [...screen.matchAll(/updateProfile\(([^;]*?)\)\.unwrap/gs)].flatMap((call) =>
      [...call[1].matchAll(/[{,]\s*([A-Za-z]+)\s*(?=[:,}])/g)]
        .map((key) => key[1])
        .filter((key) => key !== "currentPassword")
    );
    expect(sent).toContain("email");
    expect(allowed).toContain("name");
    expect(allowed).toContain("email");
    for (const key of sent) {
      expect(allowed).toContain(key);
    }
  });
});
