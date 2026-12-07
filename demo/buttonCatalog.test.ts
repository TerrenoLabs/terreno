import {describe, it} from "bun:test";
import {assert} from "chai";
import {storiesForDemo} from "./catalogContract";
import {getDemoCatalogIssues} from "./demoConfig";
import {ButtonConfiguration} from "./story-config/Button.config";

describe("Button catalog", () => {
  it("ships a copyable usage snippet and resolvable related components", () => {
    assert.include(ButtonConfiguration.usageExample, 'import {Button} from "@terreno/ui"');
    const issues = getDemoCatalogIssues();
    assert.deepEqual(
      issues.filter((issue) => issue.startsWith("Button related")),
      []
    );
    assert.deepEqual(
      issues.filter((issue) => issue.includes("related")),
      []
    );
    assert.deepEqual(
      issues.filter((issue) => issue.includes("usageExample")),
      []
    );
  });

  it("keeps Multiline off the demo page", () => {
    assert.strictEqual(ButtonConfiguration.stories.Multiline?.showInDemo, false);
    assert.notInclude(Object.keys(storiesForDemo(ButtonConfiguration.stories)), "Multiline");
  });

  it("gives every Button story interaction steps", () => {
    for (const [name, story] of Object.entries(ButtonConfiguration.stories)) {
      assert.isAtLeast(story.interactions?.length ?? 0, 1, `${name} has no interaction steps`);
    }
  });

  it("presses the primary variant and checks it is exposed as a button", () => {
    assert.deepEqual(ButtonConfiguration.stories.Variants?.interactions, [
      {action: "expectText", value: "Default/Primary"},
      {action: "expectRole", role: "button", targetTestID: "button-variant-primary"},
      {action: "press", targetTestID: "button-variant-primary"},
    ]);
  });

  it("opens the custom confirmation modal and sees its title and body", () => {
    assert.deepEqual(ButtonConfiguration.stories.Confirmation?.interactions, [
      {action: "press", targetTestID: "button-confirmation-custom"},
      {action: "expectText", value: "A Custom Title"},
      {action: "expectText", value: "And some custom text body!"},
    ]);
  });
});
