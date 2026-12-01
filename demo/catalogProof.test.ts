import {describe, it} from "bun:test";
import {assert} from "chai";

import {DemoConfig, getDemoCatalogIssues} from "./demoConfig";

describe("registered story proof", () => {
  it("gives every stable story interaction steps and every excluded story a reason", () => {
    const issues = getDemoCatalogIssues().filter(
      (issue) => issue.includes("interaction steps") || issue.includes("excluded without")
    );
    assert.deepEqual(issues, []);
  });

  it("keeps most of the catalog stable rather than excluded", () => {
    const stories = DemoConfig.flatMap((config) => Object.values(config.stories));
    const excluded = stories.filter((story) => story.stability === "exclude");
    assert.isAtMost(excluded.length / stories.length, 0.21);
  });
});
