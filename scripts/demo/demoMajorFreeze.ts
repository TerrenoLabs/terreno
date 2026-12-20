/**
 * Freezes a demo major onto its `v<major>` Netlify alias when master moves to a new major, and
 * backfills an alias for an older major on demand. See docs/how-to/demo-versions.md.
 *
 * Usage:
 *   bun scripts/demo/publishDemoVersions.ts freeze [--ref HEAD] [--previous-major N] [--plan-only]
 *   bun scripts/demo/publishDemoVersions.ts backfill --major 57 [--ref origin/master] [--plan-only]
 *   bun scripts/demo/publishDemoVersions.ts backfill --major 56 --commit 56.0.0-beta.2
 */
import {join} from "node:path";

const UI_PACKAGE_PATH = "ui/package.json";

export type DemoFreezeDecision =
  | {freeze: false; reason: string}
  | {alias: string; freeze: true; major: number};

/**
 * Production keeps updating within a major. When the new master commit's major is above the
 * previous production deploy's major, that previous major moves to its frozen `v<major>` alias.
 */
export const decideDemoFreeze = ({
  newMajor,
  previousMajor,
}: {
  newMajor: number;
  previousMajor: number;
}): DemoFreezeDecision => {
  if (newMajor <= previousMajor) {
    return {
      freeze: false,
      reason: `production stays on ${previousMajor} (new commit is ${newMajor})`,
    };
  }
  return {alias: `v${previousMajor}`, freeze: true, major: previousMajor};
};

export interface UiPackageHistoryEntry {
  /** The commit's first parent. */
  parent: string | undefined;
  major: number;
  sha: string;
}

/**
 * Finds the last first-parent commit whose ui package major was `major`: the first parent of the
 * commit that moved master above it, or `headSha` when master is still on it. `history` lists the
 * commits that changed ui/package.json, newest first.
 *
 * Before 57 the ui package used 0.x versions while releases were tagged with the Expo major, so a
 * jump from 0.x straight to `major + 1` also marks the end of `major` (this is how 56 resolves).
 */
export const findLastCommitForMajor = ({
  headSha,
  history,
  major,
}: {
  headSha: string;
  history: Iterable<UiPackageHistoryEntry>;
  major: number;
}): string | undefined => {
  let boundary: UiPackageHistoryEntry | undefined;
  let stoppedMajor: number | undefined;
  for (const entry of history) {
    if (entry.major > major) {
      boundary = entry;
      continue;
    }
    if (!boundary) {
      return entry.major === major ? headSha : undefined;
    }
    stoppedMajor = entry.major;
    break;
  }
  if (!boundary) {
    return undefined;
  }
  const endsMajor =
    stoppedMajor === major ||
    (boundary.major === major + 1 && (stoppedMajor === undefined || stoppedMajor === 0));
  return endsMajor ? boundary.parent : undefined;
};

export type GitRunner = (args: string[]) => string;

const parseMajor = (packageJson: string): number => {
  const version = String(JSON.parse(packageJson).version ?? "");
  const major = Number(version.split(".")[0]);
  if (!Number.isInteger(major)) {
    throw new Error(`Cannot read a major from ui package version "${version}"`);
  }
  return major;
};

const readMajorAt = (git: GitRunner, rev: string): number =>
  parseMajor(git(["show", `${rev}:${UI_PACKAGE_PATH}`]));

/** Lazily reads the first-parent commits that changed ui/package.json, newest first. */
function* readUiPackageHistory(git: GitRunner, ref: string): Generator<UiPackageHistoryEntry> {
  const log = git(["log", "--first-parent", "--format=%H %P", ref, "--", UI_PACKAGE_PATH]);
  for (const line of log.split("\n")) {
    const [sha, parent] = line.trim().split(" ");
    if (!sha) {
      continue;
    }
    yield {major: readMajorAt(git, sha), parent, sha};
  }
}

export const resolveLastCommitForMajor = ({
  git,
  major,
  ref,
}: {
  git: GitRunner;
  major: number;
  ref: string;
}): string => {
  const headSha = git(["rev-parse", `${ref}^{commit}`]).trim();
  const sha = findLastCommitForMajor({headSha, history: readUiPackageHistory(git, ref), major});
  if (!sha) {
    throw new Error(`No master commit has major ${major} in ${UI_PACKAGE_PATH} on ${ref}`);
  }
  return sha;
};

export interface DemoMajorCommandDeps {
  exists: (path: string) => boolean;
  /** `currentMajor` from production's live versions.json, or undefined when unreadable. */
  fetchProductionMajor: () => Promise<number | undefined>;
  git: GitRunner;
  /** Progress output. Kept off stdout so callers can capture the printed result. */
  log: (text: string) => void;
  makeTempDir: () => string;
  print: (text: string) => void;
  repoRoot: string;
  run: (
    command: string,
    args: string[],
    options: {cwd: string; env?: Record<string, string>}
  ) => void;
  writeFile: (path: string, content: string) => void;
}

interface DemoMajorArgs {
  command: string;
  commit: string | undefined;
  major: number | undefined;
  planOnly: boolean;
  previousMajor: number | undefined;
  ref: string | undefined;
}

const parseInteger = (flag: string, value: string | undefined): number => {
  const parsed = Number(value);
  if (!value || !Number.isInteger(parsed)) {
    throw new Error(`${flag} must be a number, got "${value ?? ""}"`);
  }
  return parsed;
};

/** Keeps a flag-shaped value (`--upload-pack=...`) from reaching git as an option. */
const parseRevision = (flag: string, value: string | undefined): string => {
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} must be a git revision, got "${value ?? ""}"`);
  }
  return value;
};

const parseDemoMajorArgs = (argv: string[]): DemoMajorArgs => {
  const [command = "", ...rest] = argv;
  const args: DemoMajorArgs = {
    command,
    commit: undefined,
    major: undefined,
    planOnly: false,
    previousMajor: undefined,
    ref: undefined,
  };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (flag === "--plan-only") {
      args.planOnly = true;
    } else if (flag === "--major") {
      args.major = parseInteger(flag, rest[++index]);
    } else if (flag === "--previous-major") {
      args.previousMajor = parseInteger(flag, rest[++index]);
    } else if (flag === "--ref") {
      args.ref = parseRevision(flag, rest[++index]);
    } else if (flag === "--commit") {
      args.commit = parseRevision(flag, rest[++index]);
    } else {
      throw new Error(`Unknown flag for ${command}: ${flag}`);
    }
  }
  return args;
};

/**
 * Builds the demo export of the last `major` commit on `ref` (or of `commit` when given) in a temp
 * worktree and deploys it to alias `v<major>`.
 */
const backfillMajor = ({
  commit,
  deps,
  major,
  planOnly,
  ref,
}: {
  commit?: string;
  deps: DemoMajorCommandDeps;
  major: number;
  planOnly: boolean;
  ref: string;
}): string => {
  const sha = commit
    ? deps.git(["rev-parse", `${commit}^{commit}`]).trim()
    : resolveLastCommitForMajor({git: deps.git, major, ref});
  const alias = `v${major}`;
  const subject = deps.git(["log", "-1", "--format=%cs %s", sha]).trim();
  const source = commit ? `${commit} is` : `last ${major} commit on ${ref} is`;
  deps.log(`Demo ${alias}: ${source} ${sha} (${subject})`);
  if (planOnly) {
    deps.log(`Plan only: would build ${sha} in a temp worktree and deploy it to alias ${alias}`);
    return sha;
  }

  const worktree = deps.makeTempDir();
  deps.git(["worktree", "add", "--detach", worktree, sha]);
  try {
    // Build with the old commit's own toolchain; only the deploy uses the current script.
    deps.run("bun", ["install", "--frozen-lockfile"], {cwd: worktree});
    const compileFilters = deps.exists(join(worktree, "blocks/package.json"))
      ? ["--filter", "@terreno/blocks", "--filter", "@terreno/ui"]
      : ["--filter", "@terreno/ui"];
    deps.run("bun", ["run", ...compileFilters, "compile"], {cwd: worktree});
    deps.run("bun", ["run", "--filter", "@terreno/ui", "types"], {cwd: worktree});
    deps.run("bun", ["run", "export"], {cwd: join(worktree, "demo")});
    deps.run("bash", ["demo/scripts/fix-netlify-assets.sh", "demo/dist"], {cwd: worktree});
    deps.writeFile(join(worktree, "demo/dist/_redirects"), "/*    /index.html   200\n");
    deps.run("bash", ["scripts/ci/netlify-deploy.sh", "demo", "preview", alias], {
      cwd: deps.repoRoot,
      env: {NETLIFY_PREBUILT_DIR: join(worktree, "demo/dist")},
    });
  } finally {
    deps.git(["worktree", "remove", "--force", worktree]);
  }
  return sha;
};

/** Runs `freeze` or `backfill`. Prints the frozen alias (freeze) or the deployed sha (backfill). */
export const runDemoMajorCommand = async ({
  argv,
  deps,
}: {
  argv: string[];
  deps: DemoMajorCommandDeps;
}): Promise<void> => {
  const args = parseDemoMajorArgs(argv);

  if (args.command === "backfill") {
    if (args.major === undefined) {
      throw new Error("backfill needs --major <number>");
    }
    const sha = backfillMajor({
      commit: args.commit,
      deps,
      major: args.major,
      planOnly: args.planOnly,
      ref: args.ref ?? "origin/master",
    });
    deps.print(`${sha}\n`);
    return;
  }

  if (args.command !== "freeze") {
    throw new Error(`Unknown command: ${args.command}`);
  }
  const ref = args.ref ?? "HEAD";
  const newMajor = readMajorAt(deps.git, ref);
  const previousMajor =
    args.previousMajor ?? (await deps.fetchProductionMajor()) ?? readMajorAt(deps.git, `${ref}^1`);
  const decision = decideDemoFreeze({newMajor, previousMajor});
  if (!decision.freeze) {
    deps.log(`Demo freeze: nothing to freeze, ${decision.reason}`);
    return;
  }
  deps.log(
    `Demo freeze: master moved from ${previousMajor} to ${newMajor}, freezing ${decision.alias}`
  );
  backfillMajor({deps, major: decision.major, planOnly: args.planOnly, ref});
  deps.print(`${decision.alias}\n`);
};
