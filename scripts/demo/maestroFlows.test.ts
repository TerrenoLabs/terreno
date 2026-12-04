import {describe, expect, it} from "bun:test";

import {
  ANDROID_APP_ID,
  androidRoleClass,
  buildAndroidStoryPlan,
  buildGeneratedFlows,
  escapeMaestroRegex,
  findRoleCheckFailure,
  type HierarchyNode,
  isLaunchFailure,
  openWithOneRelaunch,
  parseAndroidCheckArgs,
  parseGenerateArgs,
  parseHierarchyOutput,
  renderStoryFlow,
  selectAndroidStories,
  stepToMaestroCommands,
  storyDeepLink,
} from "./maestroFlows.ts";
import {selectStories, type WebStoryManifestEntry} from "./webStoryChecks.ts";

const variants: WebStoryManifestEntry = {
  component: "Button",
  id: "Button / Variants",
  interactions: [
    {action: "expectText", value: "Default/Primary"},
    {action: "expectRole", role: "button", targetTestID: "button-variant-primary"},
    {action: "press", targetTestID: "button-variant-primary"},
  ],
  stability: "stable",
  story: "Variants",
};

describe("generate arguments", () => {
  it("reads --check", () => {
    expect(parseGenerateArgs(["--check"])).toEqual({check: true});
  });

  it("defaults to writing every component", () => {
    expect(parseGenerateArgs([])).toEqual({check: false});
  });

  it("rejects --only, since the flows and manifest always cover the whole catalog", () => {
    expect(() => parseGenerateArgs(["--only=Button"])).toThrow("whole stable catalog");
  });

  it("rejects an unknown argument", () => {
    expect(() => parseGenerateArgs(["--nope"])).toThrow("Unknown argument --nope");
  });
});

describe("android check arguments", () => {
  it("reads --only, --update, and --device", () => {
    expect(parseAndroidCheckArgs(["--only=Button", "--update", "--device=127.0.0.1:5555"])).toEqual(
      {
        device: "127.0.0.1:5555",
        only: "Button",
        seedFrom: undefined,
        shard: undefined,
        update: true,
      }
    );
  });

  it("falls back to ANDROID_SERIAL for the device", () => {
    expect(parseAndroidCheckArgs([], {ANDROID_SERIAL: "emulator-5554"})).toEqual({
      device: "emulator-5554",
      only: undefined,
      seedFrom: undefined,
      shard: undefined,
      update: false,
    });
  });

  it("reads --shard like the web checks", () => {
    expect(parseAndroidCheckArgs(["--shard=2/8"], {}).shard).toEqual({index: 2, total: 8});
    expect(() => parseAndroidCheckArgs(["--shard=9/8"], {})).toThrow("--shard needs");
  });

  it("reads --seed-from and needs a folder", () => {
    expect(parseAndroidCheckArgs(["--seed-from=/tmp/artifacts"], {}).seedFrom).toBe(
      "/tmp/artifacts"
    );
    expect(() => parseAndroidCheckArgs(["--seed-from="], {})).toThrow("--seed-from needs");
  });

  it("needs a component name after --only", () => {
    expect(() => parseAndroidCheckArgs(["--only="])).toThrow("--only needs a component name");
  });
});

describe("story deep link", () => {
  it("opens the single-story dev route in the light theme with reduced motion", () => {
    expect(storyDeepLink({component: "Button", story: "Icon Position"})).toBe(
      "terreno://dev/Button?story=Icon%20Position&theme=light&reducedMotion=1"
    );
  });
});

describe("regex escaping", () => {
  it("escapes Maestro regex metacharacters so text matches literally", () => {
    expect(escapeMaestroRegex("Small (sm)")).toBe("Small \\(sm\\)");
    expect(escapeMaestroRegex("a.b*c?")).toBe("a\\.b\\*c\\?");
  });
});

describe("step mapping", () => {
  it("taps a testID by resource id", () => {
    expect(stepToMaestroCommands({action: "press", targetTestID: "save"})).toEqual([
      {tapOn: {id: "save"}},
    ]);
  });

  it("taps a named role by its accessible name, matched exactly", () => {
    expect(stepToMaestroCommands({action: "press", name: "Small (sm)", role: "button"})).toEqual([
      {tapOn: {text: "Small \\(sm\\)"}},
    ]);
  });

  it("types by tapping the field and entering text", () => {
    expect(stepToMaestroCommands({action: "type", targetTestID: "email", value: "a@b.co"})).toEqual(
      [{tapOn: {id: "email"}}, {inputText: "a@b.co"}]
    );
  });

  it("matches expected text as a substring, like Playwright getByText", () => {
    expect(stepToMaestroCommands({action: "expectText", value: "Small (sm)"})).toEqual([
      {assertVisible: {text: ".*Small \\(sm\\).*"}},
    ]);
  });

  it("checks the target element is visible before its text", () => {
    expect(
      stepToMaestroCommands({action: "expectText", targetTestID: "card", value: "Hi"})
    ).toEqual([{assertVisible: {id: "card"}}, {assertVisible: {text: ".*Hi.*"}}]);
  });

  it("asserts a role target is visible by id or accessible name", () => {
    expect(
      stepToMaestroCommands({action: "expectRole", role: "button", targetTestID: "save"})
    ).toEqual([{assertVisible: {id: "save"}}]);
    expect(stepToMaestroCommands({action: "expectRole", name: "Save", role: "button"})).toEqual([
      {assertVisible: {text: "Save"}},
    ]);
  });

  it("rejects a press with neither a testID nor a name, which Android cannot target", () => {
    expect(() => stepToMaestroCommands({action: "press", role: "button"})).toThrow(
      "press needs targetTestID or a role name on Android"
    );
  });

  it("rejects type and expectText without a value", () => {
    expect(() => stepToMaestroCommands({action: "type", targetTestID: "x"})).toThrow(
      "type needs value"
    );
    expect(() => stepToMaestroCommands({action: "expectText"})).toThrow("expectText needs value");
  });
});

describe("role classes", () => {
  it("maps web roles to the class React Native reports on Android", () => {
    expect(androidRoleClass("button")).toBe("android.widget.Button");
    expect(androidRoleClass("checkbox")).toBe("android.widget.CheckBox");
    expect(androidRoleClass("switch")).toBe("android.widget.Switch");
    expect(androidRoleClass("slider")).toBe("android.widget.SeekBar");
  });

  it("has no class for roles Android does not expose as a class", () => {
    expect(androidRoleClass("heading")).toBeUndefined();
  });
});

describe("story plan", () => {
  it("names the flow and golden after the story slug", () => {
    const plan = buildAndroidStoryPlan(variants);
    expect(plan.flow).toBe("Button/variants.yaml");
    expect(plan.golden).toBe("Button/variants.png");
    expect(plan.id).toBe("Button / Variants");
  });

  it("checks roles that come before the first press against the opened story", () => {
    const plan = buildAndroidStoryPlan(variants);
    expect(plan.roleChecks).toEqual([
      {className: "android.widget.Button", role: "button", testID: "button-variant-primary"},
    ]);
    expect(plan.roleWarnings).toEqual([]);
  });

  it("warns instead of checking a role after a press or one with no Android class", () => {
    const plan = buildAndroidStoryPlan({
      ...variants,
      interactions: [
        {action: "expectRole", name: "Title", role: "heading"},
        {action: "press", targetTestID: "open"},
        {action: "expectRole", name: "OK", role: "button"},
      ],
    });
    expect(plan.roleChecks).toEqual([]);
    expect(plan.roleWarnings).toEqual([
      'role "heading" has no Android class; checked visibility of name="Title" only',
      'role "button" on name="OK" comes after a press; checked visibility only',
    ]);
  });
});

describe("flow rendering", () => {
  it("opens the story cold, waits for the root, screenshots it, then runs the steps", () => {
    const yaml = renderStoryFlow(variants);
    expect(yaml).toContain(`appId: ${ANDROID_APP_ID}`);
    expect(yaml).toContain('name: "Button / Variants"');
    expect(yaml.slice(yaml.indexOf("---"))).toBe(
      [
        "---",
        "- stopApp",
        '- openLink: "terreno://dev/Button?story=Variants&theme=light&reducedMotion=1"',
        "- extendedWaitUntil:",
        "    timeout: 30000",
        "    visible:",
        '      id: "demo-preview-root"',
        "- waitForAnimationToEnd",
        "- takeScreenshot:",
        "    cropOn:",
        '      id: "demo-preview-root"',
        '    path: "Button/variants"',
        "- assertVisible:",
        '    text: ".*Default/Primary.*"',
        "- assertVisible:",
        '    id: "button-variant-primary"',
        "- tapOn:",
        '    id: "button-variant-primary"',
        "",
      ].join("\n")
    );
  });

  it("marks the file as generated", () => {
    expect(renderStoryFlow(variants)).toStartWith(
      "# Generated by scripts/demo/generateMaestroFlows.ts"
    );
  });
});

describe("generated flow set", () => {
  const excluded: WebStoryManifestEntry = {
    component: "Button",
    excludeReason: "animates forever",
    id: "Button / Spin",
    interactions: [],
    stability: "exclude",
    story: "Spin",
  };

  it("writes one flow per stable story plus a manifest the Android runner reads", () => {
    const {files, skipped} = buildGeneratedFlows({manifest: [variants, excluded], only: "Button"});
    expect(Object.keys(files).sort()).toEqual(["Button/variants.yaml", "manifest.json"]);
    expect(skipped).toEqual([{id: "Button / Spin", reason: "animates forever"}]);
    const manifest = JSON.parse(files["manifest.json"] ?? "{}");
    expect(manifest.stories.map((story: {id: string}) => story.id)).toEqual(["Button / Variants"]);
    expect(manifest.skipped).toEqual([{id: "Button / Spin", reason: "animates forever"}]);
  });

  it("leaves an Android-excluded story out of the flows and lists it as skipped on Android", () => {
    const webOnly: WebStoryManifestEntry = {
      ...variants,
      androidExcludeReason: "the iframe only renders on web",
      id: "Button / Frame",
      story: "Frame",
    };
    const {files, skipped} = buildGeneratedFlows({manifest: [variants, webOnly, excluded]});
    expect(Object.keys(files).sort()).toEqual(["Button/variants.yaml", "manifest.json"]);
    expect(skipped).toEqual([
      {id: "Button / Frame", platform: "android", reason: "the iframe only renders on web"},
      {id: "Button / Spin", reason: "animates forever"},
    ]);
    const manifest = JSON.parse(files["manifest.json"] ?? "{}");
    expect(manifest.skipped).toEqual(skipped);
  });

  it("keeps an Android-excluded story in the web run", () => {
    const webOnly: WebStoryManifestEntry = {...variants, androidExcludeReason: "web only"};
    expect(selectStories({manifest: [webOnly]}).toRun).toEqual([webOnly]);
  });

  it("fails when two stories of a component share a slug", () => {
    expect(() =>
      buildGeneratedFlows({
        manifest: [variants, {...variants, id: "Button / variants", story: "variants"}],
      })
    ).toThrow("both map to Button/variants");
  });
});

describe("role check against the Android hierarchy", () => {
  const tree: HierarchyNode = {
    attributes: {},
    children: [
      {
        attributes: {class: "android.widget.Button", "resource-id": "save"},
        children: [{attributes: {class: "android.widget.TextView", text: "Save"}, children: []}],
      },
      {
        attributes: {
          accessibilityText: "Primary default",
          class: "android.view.ViewGroup",
          "resource-id": "plain",
        },
        children: [],
      },
    ],
  };

  it("passes when the testID node has the expected class", () => {
    expect(
      findRoleCheckFailure({
        check: {className: "android.widget.Button", role: "button", testID: "save"},
        tree,
      })
    ).toBeUndefined();
  });

  it("finds a named node by its descendant text", () => {
    expect(
      findRoleCheckFailure({
        check: {className: "android.widget.Button", name: "Save", role: "button"},
        tree,
      })
    ).toBeUndefined();
  });

  it("reports the class it found when the role does not match", () => {
    expect(
      findRoleCheckFailure({
        check: {className: "android.widget.Button", role: "button", testID: "plain"},
        tree,
      })
    ).toBe(
      'expected role "button" (android.widget.Button) on testID=plain, found android.view.ViewGroup'
    );
  });

  it("reports a missing node", () => {
    expect(
      findRoleCheckFailure({
        check: {className: "android.widget.Button", name: "Nope", role: "button"},
        tree,
      })
    ).toBe('no android.widget.Button named "Nope" (role "button") on screen');
  });
});

describe("android story selection", () => {
  const manifest = {
    skipped: [{id: "Badge / Pulse", reason: "animates forever"}],
    stories: [buildAndroidStoryPlan(variants)],
  };

  it("runs every generated story and keeps the skipped ones with their reasons", () => {
    expect(selectAndroidStories({manifest})).toEqual({
      plans: manifest.stories,
      skipped: manifest.skipped,
    });
  });

  it("narrows to one component, ignoring case", () => {
    expect(selectAndroidStories({manifest, only: "button"}).plans).toHaveLength(1);
    expect(selectAndroidStories({manifest, only: "Badge"})).toEqual({
      plans: [],
      skipped: manifest.skipped,
    });
  });

  it("points at the generator when a component has no flows", () => {
    expect(() => selectAndroidStories({manifest, only: "Card"})).toThrow("demo:maestro:generate");
  });

  it("splits generated and skipped stories into disjoint shards that cover the catalog", () => {
    const stories = ["A", "B", "C", "D", "E"].map((story) =>
      buildAndroidStoryPlan({...variants, id: `Button / ${story}`, story})
    );
    const skipped = [
      {id: "Badge / Pulse", reason: "animates forever"},
      {id: "Card / Frame", platform: "android" as const, reason: "web only"},
    ];
    const shards = [1, 2, 3].map((index) =>
      selectAndroidStories({manifest: {skipped, stories}, shard: {index, total: 3}})
    );
    const ids = shards.flatMap(({plans, skipped: shardSkipped}) => [
      ...plans.map((plan) => plan.id),
      ...shardSkipped.map((story) => story.id),
    ]);
    expect(ids.sort()).toEqual(
      [...stories.map((plan) => plan.id), "Badge / Pulse", "Card / Frame"].sort()
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(shards.map(({plans}) => plans.length)).toEqual([2, 2, 1]);
    // The same shard always gets the same stories.
    expect(
      selectAndroidStories({manifest: {skipped, stories}, shard: {index: 2, total: 3}})
    ).toEqual(shards[1]);
  });
});

describe("hierarchy output", () => {
  it("parses the JSON tree after Maestro's log lines", () => {
    const output = `Running on emulator\n{"attributes":{"resource-id":"root"},"children":[{"attributes":{"text":"Hi"}}]}\n`;
    expect(parseHierarchyOutput(output)).toEqual({
      attributes: {"resource-id": "root"},
      children: [{attributes: {text: "Hi"}, children: []}],
    });
  });

  it("fails when there is no tree", () => {
    expect(() => parseHierarchyOutput("device offline")).toThrow("printed no JSON tree");
  });
});

describe("isLaunchFailure", () => {
  const crashed = [
    "Open terreno://dev/AttachmentPreview?story=Empty&theme=light&reducedMotion=1... COMPLETED",
    "Assert that id: demo-preview-root is visible... FAILED",
  ].join("\n");

  it("spots a flow whose story root never appeared", () => {
    expect(isLaunchFailure({output: crashed, status: 1})).toBe(true);
  });

  it("ignores a flow that failed after the story opened", () => {
    const stepFailed = [
      "Assert that id: demo-preview-root is visible... COMPLETED",
      'Assert that ".*Edit.*" is visible... FAILED',
    ].join("\n");
    expect(isLaunchFailure({output: stepFailed, status: 1})).toBe(false);
  });

  it("ignores a passing flow", () => {
    expect(isLaunchFailure({output: crashed, status: 0})).toBe(false);
  });

  it("spots a flow that exited before reporting any step", () => {
    const noSteps = [
      "Running on pixel6-api34",
      " > Flow InfoTooltipButton / Long",
      "",
      "==== Debug output (logs & screenshots) ====",
    ].join("\n");
    expect(isLaunchFailure({output: noSteps, status: 1})).toBe(true);
  });
});

describe("openWithOneRelaunch", () => {
  it("returns the first launch when it opens", () => {
    expect(openWithOneRelaunch(() => "tree")).toEqual({retried: false, value: "tree"});
  });

  it("relaunches once when the first launch throws", () => {
    let attempts = 0;
    const open = (): string => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("story did not open within 60s");
      }
      return "tree";
    };
    expect(openWithOneRelaunch(open)).toEqual({retried: true, value: "tree"});
    expect(attempts).toBe(2);
  });

  it("gives up after the second launch fails", () => {
    let attempts = 0;
    const open = (): string => {
      attempts += 1;
      throw new Error(`launch ${attempts} failed`);
    };
    expect(() => openWithOneRelaunch(open)).toThrow("launch 2 failed");
    expect(attempts).toBe(2);
  });
});
