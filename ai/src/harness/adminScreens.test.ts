import {afterAll, beforeAll, describe, expect, it} from "bun:test";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {
  AI_HARNESS_GROUP,
  HARNESS_APPROVALS_SCREEN,
  HARNESS_RUNS_SCREEN,
  harnessAdminScreens,
} from "./adminScreens";
import {Harness, HarnessApp} from "./harness";

describe("harnessAdminScreens", () => {
  it("lists the approvals inbox and runs screen in the AI Harness group", () => {
    expect(harnessAdminScreens()).toEqual([
      {displayName: "Approvals", group: AI_HARNESS_GROUP, name: HARNESS_APPROVALS_SCREEN},
      {displayName: "Runs", group: AI_HARNESS_GROUP, name: "harness-runs"},
    ]);
    expect(HARNESS_RUNS_SCREEN).toBe("harness-runs");
    expect(HARNESS_APPROVALS_SCREEN).toBe("harness-approvals");
    expect(AI_HARNESS_GROUP).toBe("AI Harness");
  });
});

describe("HarnessApp.adminContribution", () => {
  let harness: Harness;

  beforeAll(async () => {
    createLocalObservabilityPlugin();
    harness = await Harness.open({registry: []});
  }, 30_000);

  afterAll(async () => {
    await harness?.stop();
  });

  it("contributes the harness admin screens so AdminApp lists them", () => {
    expect(new HarnessApp({harness}).adminContribution()).toEqual({
      customScreens: harnessAdminScreens(),
    });
  });
});
