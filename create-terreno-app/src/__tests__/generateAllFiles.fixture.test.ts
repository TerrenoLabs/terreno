import {describe, test} from "bun:test";
import {createHash} from "node:crypto";
import {assert} from "chai";
import {generateAllFiles, PACKAGE_VERSION} from "../generate.js";
import fixture from "./fixtures/generateAllFiles.fixture.json" with {type: "json"};
import punctuationFixture from "./fixtures/generateAllFiles.punctuation.fixture.json" with {
  type: "json",
};

const PUNCTUATED_LABEL = `Tom's "Cafe" & Co`;

const hashAll = (appDisplayName = "X"): Record<string, string> => {
  const files = generateAllFiles({appDisplayName, appName: "x"});
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const result: Record<string, string> = {};
  for (const file of sorted) {
    const content =
      file.path === "backend/.env"
        ? file.content.replace(/^BETTER_AUTH_SECRET=[a-f0-9]{64}$/m, "BETTER_AUTH_SECRET=fixture")
        : file.content;
    result[file.path] = createHash("sha256")
      .update(content.split(PACKAGE_VERSION).join("0.0.0-fixture"))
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

describe("generateAllFiles output for a punctuated label is unchanged", () => {
  test("every file hashes to the punctuation fixture's value", () => {
    const actual = hashAll(PUNCTUATED_LABEL);
    const changed = Object.keys(punctuationFixture).filter(
      (path) => actual[path] !== (punctuationFixture as Record<string, string>)[path]
    );
    assert.deepEqual(changed, [], `changed files: ${changed.join(", ")}`);
  });
});
