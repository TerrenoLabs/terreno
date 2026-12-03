/**
 * Version dropdown data: every demo bundle reads `versions.json` from the production demo origin
 * so a frozen major learns about newer majors and previews without a rebuild.
 * The manifest is written by scripts/demo/publishDemoVersions.ts. See docs/how-to/demo-versions.md.
 */

const DEFAULT_DEMO_VERSIONS_URL = "https://terreno-demo.netlify.app/versions.json";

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

export interface DemoVersionOption {
  label: string;
  value: string;
}

interface FetchResponseLike {
  ok: boolean;
  json: () => Promise<unknown>;
}

type FetchLike = (url: string) => Promise<FetchResponseLike>;

/** Local verification points this at a fake manifest via EXPO_PUBLIC_DEMO_VERSIONS_URL. */
export const demoVersionsUrl = (override: string | undefined): string => {
  return override ? override : DEFAULT_DEMO_VERSIONS_URL;
};

export const majorFromVersion = (version: string): number => {
  return Number.parseInt(version.split(".")[0] ?? "", 10);
};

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

/** Returns null for anything that is not a usable manifest; the dropdown then stays hidden. */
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
    console.warn(`Demo version manifest unavailable: ${String(error)}`);
    return null;
  }
};

/** The selected entry is the major this bundle was built from, else the current major. */
export const defaultDemoMajor = ({
  bundleMajor,
  manifest,
}: {
  bundleMajor: number;
  manifest: DemoVersionManifest;
}): number => {
  const isListed = manifest.versions.some((version) => version.major === bundleMajor);
  return isListed ? bundleMajor : manifest.currentMajor;
};

export const demoVersionOptions = (manifest: DemoVersionManifest): DemoVersionOption[] => {
  return manifest.versions.map((version) => ({label: version.label, value: String(version.major)}));
};

/**
 * The same page on another major's deploy. Each major is its own host, so the current path,
 * query, and hash carry over onto the target's origin.
 */
export const versionPageUrl = ({
  hash = "",
  pathname = "/",
  search = "",
  targetUrl,
}: {
  hash?: string;
  pathname?: string;
  search?: string;
  targetUrl: string;
}): string => {
  const url = new URL(targetUrl);
  url.pathname = pathname;
  url.search = search;
  url.hash = hash;
  return url.toString();
};
