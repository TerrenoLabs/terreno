import {describe, test} from "bun:test";
import {assert} from "chai";
import {isTestSource} from "../../e2e/testSources.js";

describe("isTestSource", () => {
  test("treats tests and the test preload as non-production", () => {
    assert.isTrue(isTestSource("src/api/todos.test.ts"));
    assert.isTrue(isTestSource("src/tests/bunSetup.ts"));
  });

  test("keeps production sources", () => {
    assert.isFalse(isTestSource("src/server.ts"));
    assert.isFalse(isTestSource("src/api/todos.ts"));
  });
});
