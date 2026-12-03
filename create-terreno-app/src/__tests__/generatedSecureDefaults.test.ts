import {describe, test} from "bun:test";
import {assert} from "chai";
import {generateAllFiles} from "../generate.js";

describe("generated app secure defaults", () => {
  const files = generateAllFiles({appDisplayName: "Secure App", appName: "secure-app"});
  const read = (path: string): string => files.find((file) => file.path === path)?.content ?? "";

  test("backend server opts into secureDefaults enforce", () => {
    assert.include(read("backend/src/server.ts"), 'secureDefaults: "enforce"');
  });

  test("backend server sets a non-empty profileWritableFields allowlist", () => {
    assert.match(read("backend/src/server.ts"), /profileWritableFields:\s*\["[A-Za-z]+"/);
  });

  test("profileWritableFields covers every field the generated profile screen sends", () => {
    const server = read("backend/src/server.ts");
    const list = server.match(/profileWritableFields:\s*\[([^\]]*)\]/)?.[1] ?? "";
    const allowed = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const screen = Object.values(files)
      .filter((file) => file.path.startsWith("frontend/") && /profile/i.test(file.path))
      .map((file) => file.content)
      .join("\n");
    const sent = [...screen.matchAll(/updateProfile\(([^;]*?)\)\.unwrap/gs)].flatMap((call) =>
      [...call[1].matchAll(/[{,]\s*([A-Za-z]+)\s*(?=[:,}])/g)]
        .map((key) => key[1])
        .filter((key) => key !== "currentPassword")
    );
    assert.include(allowed, "name");
    assert.include(allowed, "email");
    for (const key of sent) {
      assert.include(allowed, key);
    }
  });

  test("syncdb store sets wipeOnSignOut true", () => {
    assert.include(read("frontend/store/syncdb.ts"), "wipeOnSignOut: true");
  });
});
