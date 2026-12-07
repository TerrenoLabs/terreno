import {afterEach, describe, it} from "bun:test";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

import {
  buildDemoVersionManifest,
  DEMO_PRODUCTION_URL,
  parseCliArgs,
  parseRemoteBranches,
  probeFrozenAliases,
  runPublishDemoVersions,
} from "./publishDemoVersions";

const tempDirs: string[] = [];

afterEach((): void => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, {force: true, recursive: true});
  }
});

describe("buildDemoVersionManifest", (): void => {
  it("marks preview/58 as preview and not current, 57 as current, and omits pr-* aliases", (): void => {
    const manifest = buildDemoVersionManifest({
      aliases: ["v56", "pr-1617", "pr-1700"],
      branches: ["master", "preview/58", "pr-feature"],
      productionMajor: 57,
    });

    assert.equal(manifest.currentMajor, 57);
    assert.deepEqual(manifest.versions, [
      {
        label: "58 preview",
        major: 58,
        preview: true,
        released: false,
        url: "https://v58--terreno-demo.netlify.app",
      },
      {label: "57", major: 57, preview: false, released: true, url: DEMO_PRODUCTION_URL},
      {
        label: "56",
        major: 56,
        preview: false,
        released: true,
        url: "https://v56--terreno-demo.netlify.app",
      },
    ]);
    assert.isFalse(
      manifest.versions.some((version) => version.url.includes("pr-")),
      "feature-branch aliases never reach the manifest"
    );
  });

  it("lists 58 current, 57 and 56 frozen, and 59 preview for today's majors", (): void => {
    const manifest = buildDemoVersionManifest({
      aliases: ["v57", "v56", "pr-1759"],
      branches: ["refs/heads/preview/59", "refs/heads/master"],
      productionMajor: 58,
    });

    assert.equal(manifest.currentMajor, 58);
    assert.deepEqual(
      manifest.versions.map((version) => [version.label, version.preview, version.released]),
      [
        ["59 preview", true, false],
        ["58", false, true],
        ["57", false, true],
        ["56", false, true],
      ]
    );
    assert.equal(manifest.versions[1]?.url, DEMO_PRODUCTION_URL);
    assert.equal(manifest.versions[2]?.url, "https://v57--terreno-demo.netlify.app");
  });

  it("drops a preview branch whose major is already released", (): void => {
    const manifest = buildDemoVersionManifest({
      aliases: ["v57"],
      branches: ["preview/58", "preview/57"],
      productionMajor: 58,
    });

    assert.deepEqual(
      manifest.versions.map((version) => version.label),
      ["58", "57"]
    );
  });

  it("ignores a v<major> alias at or above production", (): void => {
    const manifest = buildDemoVersionManifest({
      aliases: ["v58", "v59"],
      productionMajor: 58,
      productionUrl: "https://example.test",
    });

    assert.deepEqual(manifest.versions, [
      {label: "58", major: 58, preview: false, released: true, url: "https://example.test"},
    ]);
  });
});

describe("parseRemoteBranches", (): void => {
  it("reads branch names out of git ls-remote output", (): void => {
    const output = [
      "abc123\trefs/heads/preview/59",
      "def456\trefs/heads/master",
      "",
      "garbage",
    ].join("\n");

    assert.deepEqual(parseRemoteBranches(output), ["preview/59", "master"]);
  });
});

describe("probeFrozenAliases", (): void => {
  it("keeps only the v<major> aliases that answer", async (): Promise<void> => {
    const requested: string[] = [];
    const aliases = await probeFrozenAliases({
      fetchImpl: async (url: string): Promise<{ok: boolean}> => {
        requested.push(url);
        if (url.includes("v55")) {
          throw new Error("network down");
        }
        return {ok: url.includes("v57")};
      },
      firstMajor: 55,
      productionMajor: 58,
    });

    assert.deepEqual(aliases, ["v57"]);
    assert.deepEqual(requested, [
      "https://v57--terreno-demo.netlify.app/",
      "https://v56--terreno-demo.netlify.app/",
      "https://v55--terreno-demo.netlify.app/",
    ]);
  });
});

describe("parseCliArgs", (): void => {
  it("parses lists, numbers, and switches", (): void => {
    assert.deepEqual(
      parseCliArgs([
        "--out",
        "dist/versions.json",
        "--production-major",
        "58",
        "--aliases",
        "v57, v56",
        "--branches",
        "preview/59",
        "--probe",
        "--discover-branches",
      ]),
      {
        aliases: ["v57", "v56"],
        branches: ["preview/59"],
        discoverBranches: true,
        out: "dist/versions.json",
        probe: true,
        productionMajor: 58,
        productionUrl: undefined,
      }
    );
  });

  it("rejects an unknown flag and a non-numeric major", (): void => {
    assert.throws(() => parseCliArgs(["--nope"]), /Unknown flag/);
    assert.throws(() => parseCliArgs(["--production-major", "abc"]), /must be a number/);
  });
});

describe("runPublishDemoVersions", (): void => {
  it("writes the manifest using the ui package major, probed aliases, and remote branches", async (): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "demo-versions-"));
    tempDirs.push(dir);
    const out = join(dir, "nested/versions.json");

    const manifest = await runPublishDemoVersions({
      argv: ["--out", out, "--probe", "--discover-branches", "--aliases", "pr-12"],
      fetchImpl: async (url: string): Promise<{ok: boolean}> => ({
        ok: url.includes("v57") || url.includes("v59"),
      }),
      listRemoteBranches: (): string => "abc\trefs/heads/preview/59\n",
      print: (): void => {},
      readUiVersion: (): string => "58.3.2",
    });

    assert.equal(manifest.currentMajor, 58);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), manifest);
    assert.deepEqual(
      manifest.versions.map((version) => version.label),
      ["59 preview", "58", "57"]
    );
  });

  it("prints to stdout without --out and skips probing and discovery by default", async (): Promise<void> => {
    const printed: string[] = [];
    const manifest = await runPublishDemoVersions({
      argv: ["--production-major", "57", "--production-url", "https://example.test"],
      fetchImpl: async (): Promise<{ok: boolean}> => {
        throw new Error("must not probe");
      },
      listRemoteBranches: (): string => {
        throw new Error("must not discover");
      },
      print: (text: string): void => {
        printed.push(text);
      },
      readUiVersion: (): string => "58.0.0",
    });

    assert.equal(manifest.currentMajor, 57);
    assert.equal(manifest.versions[0]?.url, "https://example.test");
    assert.deepEqual(JSON.parse(printed.join("")), manifest);
  });

  it("omits a discovered preview branch whose v<major> alias does not answer", async (): Promise<void> => {
    const manifest = await runPublishDemoVersions({
      argv: ["--probe", "--discover-branches", "--branches", "preview/60"],
      fetchImpl: async (url: string): Promise<{ok: boolean}> => ({ok: url.includes("v60")}),
      listRemoteBranches: (): string => "abc\trefs/heads/preview/59\ndef\trefs/heads/master\n",
      print: (): void => {},
      readUiVersion: (): string => "58.0.0",
    });

    assert.deepEqual(
      manifest.versions.map((version) => version.label),
      ["60 preview", "58"]
    );
  });

  it("treats a failed branch listing as no preview branches", async (): Promise<void> => {
    const manifest = await runPublishDemoVersions({
      argv: ["--discover-branches"],
      fetchImpl: async (): Promise<{ok: boolean}> => ({ok: false}),
      listRemoteBranches: (): string => {
        throw new Error("not a git repository");
      },
      print: (): void => {},
      readUiVersion: (): string => "58.0.0",
    });

    assert.deepEqual(
      manifest.versions.map((version) => version.label),
      ["58"]
    );
  });
});

describe("demo catalog versions URL", (): void => {
  it("points demo/demo-catalog.json at the production versions.json this script publishes", (): void => {
    const catalogPath = join(import.meta.dir, "..", "..", "demo", "demo-catalog.json");
    const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {versionsUrl: string};
    assert.equal(catalog.versionsUrl, `${DEMO_PRODUCTION_URL}/versions.json`);
  });
});
