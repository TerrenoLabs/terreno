/** Exercises the runtime sign-up switch the example backend wires to admin configuration. */
import {afterEach, beforeEach, describe, expect, it} from "bun:test";

import {AppConfiguration} from "../models/appConfiguration";
import {buildBetterAuthConfig} from "./betterAuthConfig";

const ENV_KEYS = ["AUTH_PROVIDER", "AUTH_SIGN_UP", "BETTER_AUTH_SECRET"] as const;

const setSignUpOpen = async (signUpOpen: boolean): Promise<void> => {
  const config = await AppConfiguration.getConfig();
  config.set("auth.signUpOpen", signUpOpen);
  await config.save();
};

describe("runtime sign-up switch", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
    }
    process.env.AUTH_PROVIDER = "better-auth";
    process.env.BETTER_AUTH_SECRET = "runtime-switch-test-secret-0123456789";
    delete process.env.AUTH_SIGN_UP;
    await AppConfiguration.collection.deleteMany({});
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    await AppConfiguration.collection.deleteMany({});
  });

  it("is open by default and follows Configuration > auth.signUpOpen without a restart", async () => {
    const isOpen = buildBetterAuthConfig()?.signUp?.isOpen;
    expect(isOpen).toBeFunction();

    expect(await isOpen?.()).toBe(true);
    await setSignUpOpen(false);
    expect(await isOpen?.()).toBe(false);
    await setSignUpOpen(true);
    expect(await isOpen?.()).toBe(true);
  });

  it("stays closed when AUTH_SIGN_UP=closed, whatever the console says", async () => {
    process.env.AUTH_SIGN_UP = "closed";
    const isOpen = buildBetterAuthConfig()?.signUp?.isOpen;

    expect(await isOpen?.()).toBe(false);
  });
});
