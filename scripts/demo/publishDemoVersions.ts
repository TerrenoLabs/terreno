/**
 * Builds the demo version manifest (`versions.json`) that the production demo deploy publishes.
 *
 * Every demo bundle reads this file from the production origin so a frozen major learns about a
 * new preview without a rebuild. See docs/how-to/demo-versions.md.
 *
 * Usage: bun scripts/demo/publishDemoVersions.ts --out demo/dist/versions.json --probe --discover-branches
 *
 * The `freeze` and `backfill` subcommands deploy frozen `v<major>` aliases (demoMajorFreeze.ts).
 */
import {execFileSync, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";

import {runDemoMajorCommand} from "./demoMajorFreeze";

const DEMO_SITE_NAME = "terreno-demo";
export const DEMO_PRODUCTION_URL = `https://${DEMO_SITE_NAME}.netlify.app`;
/** The oldest major that has a frozen `v<major>` demo alias. */
const FIRST_VERSIONED_MAJOR = 56;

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

export interface BuildDemoVersionManifestInput {
  /** The package major the production deploy is built from. */
  productionMajor: number;
  productionUrl?: string;
  /** Netlify alias names that serve a deploy. Only `v<major>` below production counts. */
  aliases?: string[];
  /** Git branch names. Only `preview/<major>` above production counts. */
  branches?: string[];
}

const FROZEN_ALIAS_PATTERN = /^v(\d+)$/;
const PREVIEW_BRANCH_PATTERN = /^(?:refs\/heads\/)?preview\/(\d+)$/;

const demoAliasUrl = (alias: string): string => `https://${alias}--${DEMO_SITE_NAME}.netlify.app`;

/** `currentMajor` is the highest released, non-preview major. `pr-*` aliases never appear. */
export const buildDemoVersionManifest = ({
  productionMajor,
  productionUrl = DEMO_PRODUCTION_URL,
  aliases = [],
  branches = [],
}: BuildDemoVersionManifestInput): DemoVersionManifest => {
  const byMajor = new Map<number, DemoVersionEntry>();
  byMajor.set(productionMajor, {
    label: String(productionMajor),
    major: productionMajor,
    preview: false,
    released: true,
    url: productionUrl,
  });

  for (const alias of aliases) {
    const match = FROZEN_ALIAS_PATTERN.exec(alias.trim());
    if (!match) {
      continue;
    }
    const major = Number(match[1]);
    if (major >= productionMajor || byMajor.has(major)) {
      continue;
    }
    byMajor.set(major, {
      label: String(major),
      major,
      preview: false,
      released: true,
      url: demoAliasUrl(`v${major}`),
    });
  }

  for (const branch of branches) {
    const match = PREVIEW_BRANCH_PATTERN.exec(branch.trim());
    if (!match) {
      continue;
    }
    const major = Number(match[1]);
    // Once a preview major merges to master it is released, so the preview flag goes away.
    if (major <= productionMajor || byMajor.has(major)) {
      continue;
    }
    byMajor.set(major, {
      label: `${major} preview`,
      major,
      preview: true,
      released: false,
      url: demoAliasUrl(`v${major}`),
    });
  }

  const versions = [...byMajor.values()].sort((a, b) => b.major - a.major);
  const currentMajor = Math.max(
    ...versions.filter((version) => version.released && !version.preview).map((v) => v.major)
  );
  return {currentMajor, versions};
};

/** Reads branch names out of `git ls-remote --heads` output. */
export const parseRemoteBranches = (output: string): string[] => {
  return output
    .split("\n")
    .map((line) => line.split("\t")[1]?.trim())
    .filter((ref): ref is string => Boolean(ref))
    .map((ref) => ref.replace(/^refs\/heads\//, ""));
};

type FetchLike = (url: string, init?: {method?: string}) => Promise<{ok: boolean}>;

const aliasAnswers = async (fetchImpl: FetchLike, alias: string): Promise<boolean> => {
  try {
    const response = await fetchImpl(`${demoAliasUrl(alias)}/`, {method: "HEAD"});
    return response.ok;
  } catch {
    // An unreachable alias is not listed; the dropdown must never link to a dead deploy.
    return false;
  }
};

/** Returns the `v<major>` aliases below production that answer, newest first. */
export const probeFrozenAliases = async ({
  fetchImpl,
  firstMajor = FIRST_VERSIONED_MAJOR,
  productionMajor,
}: {
  fetchImpl: FetchLike;
  firstMajor?: number;
  productionMajor: number;
}): Promise<string[]> => {
  const aliases: string[] = [];
  for (let major = productionMajor - 1; major >= firstMajor; major--) {
    const alias = `v${major}`;
    if (await aliasAnswers(fetchImpl, alias)) {
      aliases.push(alias);
    }
  }
  return aliases;
};

/** Keeps non-preview branches, and preview/<major> branches whose v<major> alias answers. */
const keepDeployedPreviewBranches = async (
  fetchImpl: FetchLike,
  branches: string[]
): Promise<string[]> => {
  const kept: string[] = [];
  for (const branch of branches) {
    const match = PREVIEW_BRANCH_PATTERN.exec(branch.trim());
    if (!match || (await aliasAnswers(fetchImpl, `v${match[1]}`))) {
      kept.push(branch);
    }
  }
  return kept;
};

export interface PublishCliArgs {
  aliases: string[];
  branches: string[];
  discoverBranches: boolean;
  out: string | undefined;
  probe: boolean;
  productionMajor: number | undefined;
  productionUrl: string | undefined;
}

const splitList = (value: string): string[] =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

export const parseCliArgs = (argv: string[]): PublishCliArgs => {
  const args: PublishCliArgs = {
    aliases: [],
    branches: [],
    discoverBranches: false,
    out: undefined,
    probe: false,
    productionMajor: undefined,
    productionUrl: undefined,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = argv[index + 1] ?? "";
    if (flag === "--probe") {
      args.probe = true;
    } else if (flag === "--discover-branches") {
      args.discoverBranches = true;
    } else if (flag === "--out") {
      args.out = value;
      index++;
    } else if (flag === "--production-url") {
      args.productionUrl = value;
      index++;
    } else if (flag === "--aliases") {
      args.aliases.push(...splitList(value));
      index++;
    } else if (flag === "--branches") {
      args.branches.push(...splitList(value));
      index++;
    } else if (flag === "--production-major") {
      const major = Number(value);
      if (!Number.isInteger(major)) {
        throw new Error(`--production-major must be a number, got "${value}"`);
      }
      args.productionMajor = major;
      index++;
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return args;
};

export interface RunPublishDemoVersionsOptions {
  argv: string[];
  fetchImpl: FetchLike;
  listRemoteBranches: () => string;
  print: (text: string) => void;
  readUiVersion: () => string;
}

export const runPublishDemoVersions = async ({
  argv,
  fetchImpl,
  listRemoteBranches,
  print,
  readUiVersion,
}: RunPublishDemoVersionsOptions): Promise<DemoVersionManifest> => {
  const args = parseCliArgs(argv);
  const productionMajor = args.productionMajor ?? Number(readUiVersion().split(".")[0]);
  const aliases = [...args.aliases];
  if (args.probe) {
    aliases.push(...(await probeFrozenAliases({fetchImpl, productionMajor})));
  }
  const branches = [...args.branches];
  if (args.discoverBranches) {
    try {
      branches.push(...parseRemoteBranches(listRemoteBranches()));
    } catch (error) {
      console.warn(`Could not list preview branches: ${String(error)}`);
    }
  }
  const listedBranches = args.probe
    ? await keepDeployedPreviewBranches(fetchImpl, branches)
    : branches;

  const manifest = buildDemoVersionManifest({
    aliases,
    branches: listedBranches,
    productionMajor,
    productionUrl: args.productionUrl,
  });
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (args.out) {
    mkdirSync(dirname(args.out), {recursive: true});
    writeFileSync(args.out, json);
    console.info(`Wrote ${args.out}`);
  } else {
    print(json);
  }
  return manifest;
};

const readProductionMajor = async (): Promise<number | undefined> => {
  try {
    const response = await fetch(`${DEMO_PRODUCTION_URL}/versions.json`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return undefined;
    }
    const major = Number(((await response.json()) as Partial<DemoVersionManifest>).currentMajor);
    return Number.isInteger(major) ? major : undefined;
  } catch {
    return undefined;
  }
};

if (import.meta.main) {
  const repoRoot = join(import.meta.dir, "../..");
  const argv = process.argv.slice(2);
  if (argv[0] === "freeze" || argv[0] === "backfill") {
    await runDemoMajorCommand({
      argv,
      deps: {
        exists: existsSync,
        fetchProductionMajor: readProductionMajor,
        git: (args: string[]): string =>
          execFileSync("git", args, {cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024}),
        log: (text: string): void => {
          process.stderr.write(`${text}\n`);
        },
        makeTempDir: (): string => mkdtempSync(join(tmpdir(), "demo-backfill-")),
        print: (text: string): void => {
          process.stdout.write(text);
        },
        repoRoot,
        run: (command, args, {cwd, env}): void => {
          // Child output goes to stderr so stdout carries only the printed alias or sha.
          const result = spawnSync(command, args, {
            cwd,
            env: {...process.env, ...env},
            stdio: ["ignore", 2, 2],
          });
          if (result.status !== 0) {
            throw new Error(`${command} ${args.join(" ")} failed in ${cwd} (${result.status})`);
          }
        },
        writeFile: (path: string, content: string): void => {
          writeFileSync(path, content);
        },
      },
    });
    process.exit(0);
  }
  await runPublishDemoVersions({
    argv,
    fetchImpl: (url, init) => fetch(url, {...init, signal: AbortSignal.timeout(10_000)}),
    listRemoteBranches: (): string =>
      execFileSync("git", ["ls-remote", "--heads", "origin", "refs/heads/preview/*"], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30_000,
      }),
    print: (text: string): void => {
      process.stdout.write(text);
    },
    readUiVersion: (): string =>
      JSON.parse(readFileSync(join(repoRoot, "ui/package.json"), "utf8")).version,
  });
}
