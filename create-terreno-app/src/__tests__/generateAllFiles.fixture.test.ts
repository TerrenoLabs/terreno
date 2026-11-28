import {describe, test} from "bun:test";
import {createHash} from "node:crypto";
import {assert} from "chai";
import {generateAllFiles, PACKAGE_VERSION} from "../generate.js";
import fixture from "./fixtures/generateAllFiles.fixture.json" with {type: "json"};

const hashAll = (): Record<string, string> => {
  const files = generateAllFiles({appDisplayName: "X", appName: "x"});
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const result: Record<string, string> = {};
  for (const file of sorted) {
    result[file.path] = createHash("sha256")
      .update(file.content.split(PACKAGE_VERSION).join("0.0.0-fixture"))
      .digest("hex");
  }
  return result;
};

describe("generateAllFiles output is unchanged", () => {
  test("writes exactly the fixture's paths", () => {
    assert.deepEqual(Object.keys(hashAll()), Object.keys(fixture));
  });

  test("every file hashes to the fixture's value", () => {
    const actual = hashAll();
    const changed = Object.keys(fixture).filter(
      (path) => actual[path] !== (fixture as Record<string, string>)[path]
    );
    assert.deepEqual(changed, [], `changed files: ${changed.join(", ")}`);
  });
});
