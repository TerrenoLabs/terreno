/**
 * Chooses which demo deploy a docs build embeds, so each docs version shows the demo of its own
 * major: frozen majors embed their `v<major>` alias, the current major embeds production, and
 * docs built from a `preview/<major>` branch embed that preview while the manifest lists it.
 *
 * The constants duplicate scripts/demo/publishDemoVersions.ts and demo/demoVersions.ts because
 * the website cannot import across packages; demoEmbedUrl.test.ts pins them together.
 * See docs/how-to/demo-versions.md.
 */

export const DEMO_PRODUCTION_URL = "https://terreno-demo.netlify.app";
export const DEMO_VERSIONS_URL = `${DEMO_PRODUCTION_URL}/versions.json`;

interface DemoVersionEntry {
  major: number;
  label: string;
  url: string;
  preview: boolean;
  released: boolean;
}

export interface DemoVersionManifest {
  currentMajor: number;
  versions: DemoVersionEntry[];
}

/** What the docs build hands ComponentDemo through `siteConfig.customFields.demoEmbed`. */
export interface DemoEmbedConfig {
  /** The major this docs tree documents. */
  docsMajor: number;
  /** The production demo origin (`DEMO_URL`); the fallback for anything the manifest lacks. */
  productionUrl: string;
  /** The demo base URL resolved at build time; the page renders it before the live check. */
  baseUrl: string;
  /** Where the page re-reads the manifest at view time. */
  versionsUrl: string;
}

interface FetchResponseLike {
  ok: boolean;
  json: () => Promise<unknown>;
}

type FetchLike = (url: string) => Promise<FetchResponseLike>;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null;
};

const isVersionEntry = (value: unknown): value is DemoVersionEntry => {
  if (!isRecord(value)) {
    return false;
  }
  return (
    Number.isInteger(value.major) &&
    typeof value.label === "string" &&
    typeof value.url === "string" &&
    /^https?:\/\//.test(value.url) &&
    typeof value.preview === "boolean" &&
    typeof value.released === "boolean"
  );
};

const parseDemoVersionManifest = (value: unknown): DemoVersionManifest | null => {
  if (!isRecord(value) || !Number.isInteger(value.currentMajor)) {
    return null;
  }
  const {versions} = value;
  if (!Array.isArray(versions) || versions.length === 0 || !versions.every(isVersionEntry)) {
    return null;
  }
  return {currentMajor: value.currentMajor as number, versions};
};

/** Returns null on any failure, so callers fall back to production. */
export const fetchDemoVersionManifest = async ({
  fetchImpl,
  url,
}: {
  fetchImpl: FetchLike;
  url: string;
}): Promise<DemoVersionManifest | null> => {
  try {
    const response = await fetchImpl(url);
    if (!response.ok) {
      return null;
    }
    return parseDemoVersionManifest(await response.json());
  } catch (error) {
    console.warn(`Demo version manifest unavailable at ${url}: ${String(error)}`);
    return null;
  }
};

const majorOf = (version: string): number => {
  return Number.parseInt(version.split(".")[0] ?? "", 10);
};

/**
 * @public Read by docusaurus.config.ts, which production-mode Knip does not scan.
 * Archived docs document their release's major; the root build documents the workspace's.
 */
export const docsDemoMajor = ({
  archiveVersion,
  packageVersion,
}: {
  archiveVersion: string | undefined;
  packageVersion: string;
}): number => {
  return majorOf(archiveVersion ?? packageVersion);
};

/**
 * One rule covers every docs version: embed the manifest entry for the docs major, else
 * production. The current major's entry is production, a frozen major's is its `v<major>` alias,
 * and a listed preview's is its preview alias. Unlisted majors, such as a frozen major whose
 * alias is not deployed yet or a preview that is gone, fall back to production.
 */
export const resolveDemoBaseUrl = ({
  docsMajor,
  manifest,
  productionUrl,
}: {
  docsMajor: number;
  manifest: DemoVersionManifest | null;
  productionUrl: string;
}): string => {
  if (!manifest) {
    return productionUrl;
  }
  const entry = manifest.versions.find((version) => version.major === docsMajor);
  if (!entry || (entry.released && !entry.preview && entry.major === manifest.currentMajor)) {
    return productionUrl;
  }
  return entry.url;
};

export const demoEmbedUrls = ({
  baseUrl,
  name,
}: {
  baseUrl: string;
  name: string;
}): {embedSrc: string; playgroundHref: string} => {
  const playgroundHref = `${baseUrl.replace(/\/+$/, "")}/demo/${encodeURIComponent(name)}`;
  return {embedSrc: `${playgroundHref}?embed=1`, playgroundHref};
};
