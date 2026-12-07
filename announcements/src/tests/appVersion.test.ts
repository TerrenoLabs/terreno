import {describe, expect, it} from "bun:test";
import {
  compareAppVersions,
  isValidAppVersion,
  parseAppVersion,
  parseQueryAppVersion,
  passesMinAppVersion,
} from "../appVersion";

const compare = (left: string, right: string): number => {
  const parsedLeft = parseAppVersion(left);
  const parsedRight = parseAppVersion(right);
  if (!parsedLeft || !parsedRight) {
    throw new Error(`invalid version in test: ${left} / ${right}`);
  }
  return Math.sign(compareAppVersions(parsedLeft, parsedRight));
};

describe("appVersion", () => {
  it("accepts semver with optional v prefix, prerelease, and build metadata", () => {
    expect(isValidAppVersion("2.4.0")).toBe(true);
    expect(isValidAppVersion("v2.4.0")).toBe(true);
    expect(isValidAppVersion("2.4.0-beta.1")).toBe(true);
    expect(isValidAppVersion("2.4.0+1842")).toBe(true);
  });

  it("rejects non-semver strings", () => {
    for (const value of ["", "2.4", "2", "2.4.0.1", "02.4.0", "latest", "2026.12", undefined, 3]) {
      expect(isValidAppVersion(value)).toBe(false);
    }
  });

  it("orders versions numerically, not lexically", () => {
    expect(compare("2.10.0", "2.9.0")).toBe(1);
    expect(compare("1.0.10", "1.0.9")).toBe(1);
    expect(compare("2.4.0", "2.4.0")).toBe(0);
    expect(compare("v2.4.0", "2.4.0")).toBe(0);
    expect(compare("2.4.0+5", "2.4.0+9")).toBe(0);
    expect(compare("1.9.9", "2.0.0")).toBe(-1);
  });

  it("orders prereleases below their release", () => {
    expect(compare("2.4.0-beta.1", "2.4.0")).toBe(-1);
    expect(compare("2.4.0-alpha", "2.4.0-beta")).toBe(-1);
    expect(compare("2.4.0-beta.2", "2.4.0-beta.10")).toBe(-1);
    expect(compare("2.4.0-beta", "2.4.0-beta.1")).toBe(-1);
    expect(compare("2.4.0-1", "2.4.0-alpha")).toBe(-1);
  });

  it("parses the appVersion query param only when it is semver", () => {
    expect(parseQueryAppVersion(" 2.4.0 ")).toBe("2.4.0");
    expect(parseQueryAppVersion("nope")).toBeUndefined();
    expect(parseQueryAppVersion(["2.4.0"])).toBeUndefined();
    expect(parseQueryAppVersion(undefined)).toBeUndefined();
  });

  it("gates on minAppVersion and hides gated notes from clients without a version", () => {
    const gated = {minAppVersion: "2.4.0"};
    expect(passesMinAppVersion({announcement: gated, appVersion: "2.3.9"})).toBe(false);
    expect(passesMinAppVersion({announcement: gated, appVersion: "2.4.0-rc.1"})).toBe(false);
    expect(passesMinAppVersion({announcement: gated, appVersion: "2.4.0"})).toBe(true);
    expect(passesMinAppVersion({announcement: gated, appVersion: "3.0.0"})).toBe(true);
    expect(passesMinAppVersion({announcement: gated})).toBe(false);
    expect(passesMinAppVersion({announcement: {}})).toBe(true);
    expect(passesMinAppVersion({announcement: {minAppVersion: null}})).toBe(true);
  });
});
