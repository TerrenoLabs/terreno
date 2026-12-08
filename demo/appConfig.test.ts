import {afterEach, describe, expect, it} from "bun:test";
import type {ExpoConfig} from "expo/config";

import appConfig, {withNoDefaultFocusHighlight} from "./app.config";

type StylesMod = (config: {modResults: unknown}) => Promise<{modResults: unknown}>;

const originalAppiumCi = process.env.APPIUM_CI;

const resolveConfig = (appiumCi: string | undefined): ExpoConfig => {
  if (appiumCi === undefined) {
    delete process.env.APPIUM_CI;
  } else {
    process.env.APPIUM_CI = appiumCi;
  }
  return appConfig({config: {} as ExpoConfig} as Parameters<typeof appConfig>[0]);
};

describe("demo app config", () => {
  afterEach(() => {
    if (originalAppiumCi === undefined) {
      delete process.env.APPIUM_CI;
    } else {
      process.env.APPIUM_CI = originalAppiumCi;
    }
  });

  it("turns off the default focus highlight only in the test APK", () => {
    const pluginsOf = (config: ExpoConfig): unknown[] => (config.plugins ?? []) as unknown[];
    expect(pluginsOf(resolveConfig("true"))).toContain(withNoDefaultFocusHighlight);
    expect(pluginsOf(resolveConfig(undefined))).not.toContain(withNoDefaultFocusHighlight);
  });

  it("writes defaultFocusHighlightEnabled=false into the app theme", async () => {
    const config = withNoDefaultFocusHighlight({name: "demo", slug: "demo"});
    const {mods} = config as {mods?: {android?: {styles?: StylesMod}}};
    const mod = mods?.android?.styles;
    expect(mod).toBeDefined();
    const xml = {resources: {style: [{$: {name: "AppTheme", parent: "Theme.AppCompat"}, item: []}]}};
    const result = (await mod?.({modResults: xml} as never)) as {
      modResults: {resources: {style: {$: {name: string}; item: {$: {name: string}; _: string}[]}[]}};
    };
    const theme = result.modResults.resources.style.find((style) => style.$.name === "AppTheme");
    expect(theme?.item).toContainEqual({
      $: {name: "android:defaultFocusHighlightEnabled"},
      _: "false",
    });
  });
});
