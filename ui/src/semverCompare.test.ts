import {describe, expect, it} from "bun:test";

import {compareSemver, parseSemver} from "./semverCompare";

const compare = (left: string, right: string): number => {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  if (!parsedLeft || !parsedRight) {
    throw new Error(`Invalid semver in test: ${left} or ${right}`);
  }
  return Math.sign(compareSemver(parsedLeft, parsedRight));
};

describe("parseSemver", () => {
  it("parses core, prerelease, build metadata, and a leading v", () => {
    expect(parseSemver(" v1.2.3-beta.1+sha.5 ")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["beta", "1"],
    });
    expect(parseSemver("2.0.0")?.prerelease).toEqual([]);
  });

  it("rejects missing and non-semver values", () => {
    expect(parseSemver(undefined)).toBeUndefined();
    expect(parseSemver("1.2")).toBeUndefined();
    expect(parseSemver("01.2.3")).toBeUndefined();
    expect(parseSemver("latest")).toBeUndefined();
  });
});

describe("compareSemver", () => {
  it("orders by major, minor, then patch", () => {
    expect(compare("2.0.0", "1.9.9")).toBe(1);
    expect(compare("1.10.0", "1.9.0")).toBe(1);
    expect(compare("1.2.3", "1.2.4")).toBe(-1);
    expect(compare("1.2.3", "1.2.3+build")).toBe(0);
  });

  it("ranks a release above its prereleases", () => {
    expect(compare("1.2.0", "1.2.0-rc.1")).toBe(1);
    expect(compare("1.2.0-rc.1", "1.2.0")).toBe(-1);
  });

  it("compares prerelease identifiers by semver precedence", () => {
    expect(compare("1.0.0-alpha.2", "1.0.0-alpha.10")).toBe(-1);
    expect(compare("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compare("1.0.0-alpha", "1.0.0-1")).toBe(1);
    expect(compare("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(compare("1.0.0-beta", "1.0.0-alpha")).toBe(1);
    expect(compare("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compare("1.0.0-alpha.1", "1.0.0-alpha")).toBe(1);
    expect(compare("1.0.0-rc.1", "1.0.0-rc.1")).toBe(0);
  });
});
