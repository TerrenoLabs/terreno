import {describe, it} from "bun:test";
import {assert} from "chai";

import {
  type DemoVersionManifest,
  defaultDemoMajor,
  demoVersionOptions,
  demoVersionsUrl,
  fetchDemoVersionManifest,
  majorFromVersion,
  versionPageUrl,
} from "./demoVersions";

const fixture: DemoVersionManifest = {
  currentMajor: 57,
  versions: [
    {
      label: "58 preview",
      major: 58,
      preview: true,
      released: false,
      url: "https://v58--terreno-demo.netlify.app",
    },
    {label: "57", major: 57, preview: false, released: true, url: "https://terreno-demo.netlify.app"},
    {
      label: "56",
      major: 56,
      preview: false,
      released: true,
      url: "https://v56--terreno-demo.netlify.app",
    },
  ],
};

const PRODUCTION_VERSIONS_URL = "https://terreno-demo.netlify.app/versions.json";

const parseBody = (body: unknown): Promise<DemoVersionManifest | null> =>
  fetchDemoVersionManifest({
    fetchImpl: async () => ({json: async (): Promise<unknown> => body, ok: true}),
    url: "x",
  });

describe("manifest parsing", (): void => {
  it("accepts a well-formed manifest", async (): Promise<void> => {
    assert.deepEqual(await parseBody(JSON.parse(JSON.stringify(fixture))), fixture);
  });

  it("rejects malformed manifests so the dropdown stays hidden", async (): Promise<void> => {
    assert.isNull(await parseBody(null));
    assert.isNull(await parseBody("57"));
    assert.isNull(await parseBody({currentMajor: "57", versions: []}));
    assert.isNull(await parseBody({currentMajor: 57, versions: []}));
    assert.isNull(await parseBody({currentMajor: 57, versions: [{label: "57", major: 57}]}));
    assert.isNull(
      await parseBody({
        currentMajor: 57,
        versions: [{...fixture.versions[1], url: "javascript:alert(1)"}],
      })
    );
  });
});

describe("fetchDemoVersionManifest", (): void => {
  it("returns the parsed manifest", async (): Promise<void> => {
    const requested: string[] = [];
    const manifest = await fetchDemoVersionManifest({
      fetchImpl: async (url: string) => {
        requested.push(url);
        return {json: async (): Promise<unknown> => fixture, ok: true};
      },
      url: "https://example.test/versions.json",
    });

    assert.deepEqual(manifest, fixture);
    assert.deepEqual(requested, ["https://example.test/versions.json"]);
  });

  it("returns null when the request fails, errors, or the body is not a manifest", async (): Promise<void> => {
    assert.isNull(
      await fetchDemoVersionManifest({
        fetchImpl: async () => {
          throw new TypeError("CORS blocked");
        },
        url: "x",
      })
    );
    assert.isNull(
      await fetchDemoVersionManifest({
        fetchImpl: async () => ({json: async (): Promise<unknown> => fixture, ok: false}),
        url: "x",
      })
    );
    assert.isNull(
      await fetchDemoVersionManifest({
        fetchImpl: async () => ({json: async (): Promise<unknown> => ({}), ok: true}),
        url: "x",
      })
    );
  });
});

describe("defaultDemoMajor", (): void => {
  it("selects this bundle's major when the manifest lists it", (): void => {
    assert.equal(defaultDemoMajor({bundleMajor: 56, manifest: fixture}), 56);
    assert.equal(defaultDemoMajor({bundleMajor: 58, manifest: fixture}), 58);
  });

  it("falls back to the current major when this bundle's major is not listed", (): void => {
    assert.equal(defaultDemoMajor({bundleMajor: 60, manifest: fixture}), 57);
  });
});

describe("demoVersionOptions", (): void => {
  it("uses the manifest labels, newest first", (): void => {
    assert.deepEqual(demoVersionOptions(fixture), [
      {label: "58 preview", value: "58"},
      {label: "57", value: "57"},
      {label: "56", value: "56"},
    ]);
  });
});

describe("majorFromVersion and demoVersionsUrl", (): void => {
  it("reads the major out of a semver string", (): void => {
    assert.equal(majorFromVersion("58.3.2"), 58);
    assert.isNaN(majorFromVersion("next"));
  });

  it("prefers the env override and defaults to production", (): void => {
    assert.equal(demoVersionsUrl(undefined), PRODUCTION_VERSIONS_URL);
    assert.equal(demoVersionsUrl(""), PRODUCTION_VERSIONS_URL);
    assert.equal(demoVersionsUrl("http://localhost:9999/v.json"), "http://localhost:9999/v.json");
  });
});

describe("versionPageUrl", () => {
  it("keeps the current story, query, and hash on the target deploy", () => {
    assert.strictEqual(
      versionPageUrl({
        hash: "#props",
        pathname: "/demo/Button",
        search: "?story=primary",
        targetUrl: "https://v56.demo.example.com/",
      }),
      "https://v56.demo.example.com/demo/Button?story=primary#props"
    );
  });

  it("lands on the target's home page when there is no path", () => {
    assert.strictEqual(
      versionPageUrl({targetUrl: "https://v56.demo.example.com"}),
      "https://v56.demo.example.com/"
    );
  });
});
