import {describe, expect, it} from "bun:test";

import {demoVersionsUrl} from "../../demo/demoVersions";
import {DEMO_PRODUCTION_URL as PUBLISHED_DEMO_PRODUCTION_URL} from "../../scripts/demo/publishDemoVersions";
import {
  DEMO_PRODUCTION_URL,
  DEMO_VERSIONS_URL,
  type DemoVersionManifest,
  demoEmbedUrls,
  docsDemoMajor,
  fetchDemoVersionManifest,
  resolveDemoBaseUrl,
} from "./demoEmbedUrl";

const V57_URL = "https://v57--terreno-demo.netlify.app";
const V59_URL = "https://v59--terreno-demo.netlify.app";

const manifestWithPreview: DemoVersionManifest = {
  currentMajor: 58,
  versions: [
    {label: "59 preview", major: 59, preview: true, released: false, url: V59_URL},
    {label: "58", major: 58, preview: false, released: true, url: DEMO_PRODUCTION_URL},
    {label: "57", major: 57, preview: false, released: true, url: V57_URL},
  ],
};

const manifestWithoutPreview: DemoVersionManifest = {
  currentMajor: 58,
  versions: manifestWithPreview.versions.filter((version) => !version.preview),
};

const embedSrcFor = (docsMajor: number, manifest: DemoVersionManifest | null): string => {
  const baseUrl = resolveDemoBaseUrl({docsMajor, manifest, productionUrl: DEMO_PRODUCTION_URL});
  return demoEmbedUrls({baseUrl, name: "Button"}).embedSrc;
};

describe("resolveDemoBaseUrl", () => {
  it("embeds the 57 demo alias with ?embed=1 for 57 docs", () => {
    expect(embedSrcFor(57, manifestWithPreview)).toBe(`${V57_URL}/demo/Button?embed=1`);
  });

  it("embeds production for the current major's docs", () => {
    expect(embedSrcFor(58, manifestWithPreview)).toBe(`${DEMO_PRODUCTION_URL}/demo/Button?embed=1`);
  });

  it("embeds the preview alias for next docs when the manifest lists that preview", () => {
    expect(embedSrcFor(59, manifestWithPreview)).toBe(`${V59_URL}/demo/Button?embed=1`);
  });

  it("falls back to production for next docs when the preview is missing", () => {
    expect(embedSrcFor(59, manifestWithoutPreview)).toBe(
      `${DEMO_PRODUCTION_URL}/demo/Button?embed=1`
    );
  });

  it("falls back to production when a frozen major has no alias yet", () => {
    expect(embedSrcFor(56, manifestWithPreview)).toBe(`${DEMO_PRODUCTION_URL}/demo/Button?embed=1`);
  });

  it("falls back to production without a manifest", () => {
    expect(embedSrcFor(57, null)).toBe(`${DEMO_PRODUCTION_URL}/demo/Button?embed=1`);
  });

  it("honors a production override such as DEMO_URL", () => {
    expect(
      resolveDemoBaseUrl({
        docsMajor: 59,
        manifest: manifestWithoutPreview,
        productionUrl: "http://localhost:8085",
      })
    ).toBe("http://localhost:8085");
  });
});

describe("demoEmbedUrls", () => {
  it("encodes the story name and keeps the playground link without embed", () => {
    expect(demoEmbedUrls({baseUrl: V57_URL, name: "Date Time"})).toEqual({
      embedSrc: `${V57_URL}/demo/Date%20Time?embed=1`,
      playgroundHref: `${V57_URL}/demo/Date%20Time`,
    });
  });

  it("drops a trailing slash on the base URL", () => {
    expect(demoEmbedUrls({baseUrl: `${V57_URL}/`, name: "Button"}).embedSrc).toBe(
      `${V57_URL}/demo/Button?embed=1`
    );
  });
});

describe("docsDemoMajor", () => {
  it("uses the archived docs version's major", () => {
    expect(docsDemoMajor({archiveVersion: "57.2.0", packageVersion: "58.3.0"})).toBe(57);
  });

  it("uses the workspace package major for the unreleased docs", () => {
    expect(docsDemoMajor({archiveVersion: undefined, packageVersion: "59.0.0-beta.1"})).toBe(59);
  });
});

describe("fetchDemoVersionManifest", () => {
  const respond =
    (body: unknown, ok = true) =>
    async (): Promise<{ok: boolean; json: () => Promise<unknown>}> => ({
      json: async (): Promise<unknown> => body,
      ok,
    });

  it("returns a valid manifest", async () => {
    expect(
      await fetchDemoVersionManifest({fetchImpl: respond(manifestWithPreview), url: "x"})
    ).toEqual(manifestWithPreview);
  });

  it("returns null for a failed response", async () => {
    expect(
      await fetchDemoVersionManifest({fetchImpl: respond(manifestWithPreview, false), url: "x"})
    ).toBeNull();
  });

  it("returns null for a malformed manifest", async () => {
    expect(
      await fetchDemoVersionManifest({fetchImpl: respond({versions: []}), url: "x"})
    ).toBeNull();
  });

  it("returns null when the SPA fallback serves HTML instead of JSON", async () => {
    const fetchImpl = async (): Promise<{ok: boolean; json: () => Promise<unknown>}> => ({
      json: async (): Promise<unknown> => {
        throw new SyntaxError("Unexpected token '<'");
      },
      ok: true,
    });
    expect(await fetchDemoVersionManifest({fetchImpl, url: "x"})).toBeNull();
  });

  it("returns null when the request throws", async () => {
    const fetchImpl = async (): Promise<{ok: boolean; json: () => Promise<unknown>}> => {
      throw new Error("offline");
    };
    expect(await fetchDemoVersionManifest({fetchImpl, url: "x"})).toBeNull();
  });
});

describe("shared demo constants", () => {
  it("matches the production origin the manifest publisher writes", () => {
    expect(DEMO_PRODUCTION_URL).toBe(PUBLISHED_DEMO_PRODUCTION_URL);
  });

  it("reads versions.json from the production origin", () => {
    expect(DEMO_VERSIONS_URL).toBe(`${PUBLISHED_DEMO_PRODUCTION_URL}/versions.json`);
    expect(DEMO_VERSIONS_URL).toBe(demoVersionsUrl(undefined));
  });
});
