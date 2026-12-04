import {afterAll, beforeAll, describe, it, setDefaultTimeout} from "bun:test";
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {assert} from "chai";

import {
  type DemoMajorCommandDeps,
  decideDemoFreeze,
  findLastCommitForMajor,
  type GitRunner,
  resolveLastCommitForMajor,
  runDemoMajorCommand,
  type UiPackageHistoryEntry,
} from "./demoMajorFreeze";

interface FakeDeploy {
  sha: string;
  major: number;
}

/** Replays a production deploy history, returning the freeze each deploy would perform. */
const replayDeploys = (deploys: FakeDeploy[]): (string | undefined)[] => {
  const frozen: (string | undefined)[] = [];
  for (let index = 1; index < deploys.length; index++) {
    const decision = decideDemoFreeze({
      newMajor: deploys[index].major,
      previousMajor: deploys[index - 1].major,
    });
    frozen.push(decision.freeze ? decision.alias : undefined);
  }
  return frozen;
};

describe("decideDemoFreeze", (): void => {
  it("freezes nothing while ordinary 57 commits keep updating production", (): void => {
    const frozen = replayDeploys([
      {major: 57, sha: "a1"},
      {major: 57, sha: "a2"},
      {major: 57, sha: "a3"},
    ]);
    assert.deepEqual(frozen, [undefined, undefined]);
  });

  it("freezes the previous production major onto v57 when master moves from 57 to 58", (): void => {
    const frozen = replayDeploys([
      {major: 57, sha: "a1"},
      {major: 57, sha: "a2"},
      {major: 58, sha: "b1"},
      {major: 58, sha: "b2"},
    ]);
    assert.deepEqual(frozen, [undefined, "v57", undefined]);
  });

  it("freezes only the previous production major when a major is skipped", (): void => {
    assert.deepEqual(decideDemoFreeze({newMajor: 59, previousMajor: 57}), {
      alias: "v57",
      freeze: true,
      major: 57,
    });
  });

  it("freezes nothing when the major goes down", (): void => {
    assert.isFalse(decideDemoFreeze({newMajor: 57, previousMajor: 58}).freeze);
  });
});

const entry = (sha: string, version: string, parent = `${sha}^`): UiPackageHistoryEntry => ({
  major: Number(version.split(".")[0]),
  parent,
  sha,
});

// Newest first, like `git log --first-parent -- ui/package.json`. Mirrors the real master: the
// ui package said 0.31.0 through the 56 era and jumped straight to 57.0.0.
const fakeMasterHistory: UiPackageHistoryEntry[] = [
  entry("c3", "58.1.0"),
  entry("c2", "58.0.0", "b9"),
  entry("b8", "57.22.0"),
  entry("b2", "57.1.0"),
  entry("b1", "57.0.0", "a9"),
  entry("a8", "0.31.0"),
  entry("a2", "0.30.0"),
];

describe("findLastCommitForMajor", (): void => {
  it("returns the first parent of the commit that moved master from 57 to 58", (): void => {
    assert.equal(
      findLastCommitForMajor({headSha: "head", history: fakeMasterHistory, major: 57}),
      "b9"
    );
  });

  it("returns the parent of the first 57 commit for 56, which the ui package called 0.x", (): void => {
    assert.equal(
      findLastCommitForMajor({headSha: "head", history: fakeMasterHistory, major: 56}),
      "a9"
    );
  });

  it("returns the head commit for the major master is still on", (): void => {
    assert.equal(
      findLastCommitForMajor({headSha: "head", history: fakeMasterHistory, major: 58}),
      "head"
    );
  });

  it("returns undefined for a major master never had", (): void => {
    for (const major of [40, 55, 59]) {
      assert.isUndefined(
        findLastCommitForMajor({headSha: "head", history: fakeMasterHistory, major}),
        `major ${major}`
      );
    }
  });

  it("stops reading history once the boundary is found", (): void => {
    const read: string[] = [];
    const lazyHistory = function* (): Generator<UiPackageHistoryEntry> {
      for (const item of fakeMasterHistory) {
        read.push(item.sha);
        yield item;
      }
    };
    findLastCommitForMajor({headSha: "head", history: lazyHistory(), major: 57});
    assert.deepEqual(read, ["c3", "c2", "b8"]);
  });
});

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, {cwd, encoding: "utf8"}).trim();

interface FixtureRepo {
  root: string;
  shas: Record<string, string>;
}

let fixtureRepo: FixtureRepo | undefined;

// The fixture repository and the freeze runs shell out to git many times, which is slow in
// sandboxed CI containers.
setDefaultTimeout(60_000);

beforeAll((): void => {
  makeRepo();
});

afterAll((): void => {
  if (fixtureRepo) {
    rmSync(fixtureRepo.root, {force: true, recursive: true});
  }
});

/**
 * A real repository with ui/package.json versions and unrelated commits between them. Tests only
 * read it, so it is built once: git is slow in the sandbox.
 */
const makeRepo = (): FixtureRepo => {
  if (fixtureRepo) {
    return fixtureRepo;
  }
  const root = mkdtempSync(join(tmpdir(), "demo-major-freeze-"));
  mkdirSync(join(root, "ui"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  const shas: Record<string, string> = {};
  const commit = (label: string, version?: string): void => {
    if (version) {
      writeFileSync(join(root, "ui/package.json"), `{"version": "${version}"}\n`);
    } else {
      writeFileSync(join(root, "notes.txt"), label);
    }
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", label]);
    shas[label] = git(root, ["rev-parse", "HEAD"]);
  };
  commit("ui-0.31", "0.31.0");
  commit("last-56");
  commit("ui-57.0", "57.0.0");
  commit("ui-57.1", "57.1.0");
  commit("last-57");
  commit("ui-58.0", "58.0.0");
  commit("ordinary-58");
  fixtureRepo = {root, shas};
  return fixtureRepo;
};

const realGit =
  (cwd: string): GitRunner =>
  (args: string[]): string =>
    execFileSync("git", args, {cwd, encoding: "utf8"});

describe("resolveLastCommitForMajor against a real repository", (): void => {
  it("finds the last commit for 57, 56, and the current major", (): void => {
    const {root, shas} = makeRepo();
    const run = realGit(root);

    assert.equal(resolveLastCommitForMajor({git: run, major: 57, ref: "master"}), shas["last-57"]);
    assert.equal(resolveLastCommitForMajor({git: run, major: 56, ref: "master"}), shas["last-56"]);
    assert.equal(
      resolveLastCommitForMajor({git: run, major: 58, ref: "master"}),
      shas["ordinary-58"]
    );
  });

  it("throws a clear error for a major master never had", (): void => {
    const {root} = makeRepo();
    assert.throws(
      () => resolveLastCommitForMajor({git: realGit(root), major: 50, ref: "master"}),
      /No master commit has major 50/
    );
  });
});

interface RecordedRun {
  args: string[];
  command: string;
  cwd: string;
  env?: Record<string, string>;
}

interface FakeDeps {
  deps: DemoMajorCommandDeps;
  gitCalls: string[][];
  logs: string[];
  printed: string[];
  runs: RecordedRun[];
  shas: Record<string, string>;
  written: Record<string, string>;
}

const makeFakeDeps = ({
  productionMajor,
  existing = [],
}: {
  productionMajor: number | undefined;
  existing?: string[];
}): FakeDeps => {
  const {root, shas} = makeRepo();
  const gitCalls: string[][] = [];
  const logs: string[] = [];
  const printed: string[] = [];
  const runs: RecordedRun[] = [];
  const written: Record<string, string> = {};
  const deps: DemoMajorCommandDeps = {
    exists: (path: string): boolean => existing.some((suffix) => path.endsWith(suffix)),
    fetchProductionMajor: async (): Promise<number | undefined> => productionMajor,
    git: (args: string[]): string => {
      gitCalls.push(args);
      if (args[0] === "worktree") {
        return "";
      }
      return execFileSync("git", args, {cwd: root, encoding: "utf8"});
    },
    log: (text: string): void => {
      logs.push(text);
    },
    makeTempDir: (): string => "/tmp/wt",
    print: (text: string): void => {
      printed.push(text);
    },
    repoRoot: "/repo",
    run: (command, args, options): void => {
      runs.push({args, command, cwd: options.cwd, env: options.env});
    },
    writeFile: (path: string, content: string): void => {
      written[path] = content;
    },
  };
  return {deps, gitCalls, logs, printed, runs, shas, written};
};

describe("runDemoMajorCommand backfill", (): void => {
  it("prints the resolved revision and builds nothing with --plan-only", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});

    await runDemoMajorCommand({
      argv: ["backfill", "--major", "56", "--ref", "master", "--plan-only"],
      deps: fake.deps,
    });

    assert.deepEqual(fake.printed, [`${fake.shas["last-56"]}\n`]);
    assert.deepEqual(fake.runs, []);
    assert.isFalse(fake.gitCalls.some((args) => args[0] === "worktree"));
    assert.isTrue(fake.logs.some((line) => line.includes("v56")));
  });

  it("builds the resolved commit in a temp worktree and deploys it to alias v57", async (): Promise<void> => {
    const fake = makeFakeDeps({existing: ["/tmp/wt/blocks/package.json"], productionMajor: 58});

    await runDemoMajorCommand({
      argv: ["backfill", "--major", "57", "--ref", "master"],
      deps: fake.deps,
    });

    const sha = fake.shas["last-57"];
    assert.deepEqual(
      fake.gitCalls.find((args) => args[0] === "worktree" && args[1] === "add"),
      ["worktree", "add", "--detach", "/tmp/wt", sha]
    );
    assert.deepEqual(
      fake.runs.map((run) => `${run.cwd}$ ${run.command} ${run.args.join(" ")}`),
      [
        "/tmp/wt$ bun install --frozen-lockfile",
        "/tmp/wt$ bun run --filter @terreno/blocks --filter @terreno/ui compile",
        "/tmp/wt$ bun run --filter @terreno/ui types",
        "/tmp/wt/demo$ bun run export",
        "/tmp/wt$ bash demo/scripts/fix-netlify-assets.sh demo/dist",
        "/repo$ bash scripts/ci/netlify-deploy.sh demo preview v57",
      ]
    );
    assert.equal(fake.runs.at(-1)?.env?.NETLIFY_PREBUILT_DIR, "/tmp/wt/demo/dist");
    assert.equal(fake.written["/tmp/wt/demo/dist/_redirects"], "/*    /index.html   200\n");
    assert.deepEqual(fake.gitCalls.at(-1), ["worktree", "remove", "--force", "/tmp/wt"]);
    assert.deepEqual(fake.printed, [`${sha}\n`]);
  });

  it("skips the blocks compile for commits from before blocks existed", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});

    await runDemoMajorCommand({
      argv: ["backfill", "--major", "56", "--ref", "master"],
      deps: fake.deps,
    });

    assert.include(
      fake.runs.map((run) => `${run.command} ${run.args.join(" ")}`),
      "bun run --filter @terreno/ui compile"
    );
  });

  it("removes the worktree when the build fails", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});
    fake.deps.run = (): void => {
      throw new Error("build failed");
    };

    let caught: unknown;
    try {
      await runDemoMajorCommand({
        argv: ["backfill", "--major", "57", "--ref", "master"],
        deps: fake.deps,
      });
    } catch (error) {
      caught = error;
    }
    assert.match(String(caught), /build failed/);
    assert.deepEqual(fake.gitCalls.at(-1), ["worktree", "remove", "--force", "/tmp/wt"]);
  });

  it("deploys an explicit --commit instead of the resolved revision", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});
    const sha = fake.shas["ui-0.31"];

    await runDemoMajorCommand({
      argv: ["backfill", "--major", "56", "--commit", sha.slice(0, 12)],
      deps: fake.deps,
    });

    assert.deepEqual(
      fake.gitCalls.find((args) => args[0] === "worktree" && args[1] === "add"),
      ["worktree", "add", "--detach", "/tmp/wt", sha]
    );
    assert.equal(fake.runs.at(-1)?.args.join(" "), "scripts/ci/netlify-deploy.sh demo preview v56");
    assert.deepEqual(fake.printed, [`${sha}\n`]);
  });

  it("rejects a missing --major", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});
    let caught: unknown;
    try {
      await runDemoMajorCommand({argv: ["backfill"], deps: fake.deps});
    } catch (error) {
      caught = error;
    }
    assert.match(String(caught), /--major/);
  });

  it("rejects a --commit or --ref value that looks like a flag", async (): Promise<void> => {
    for (const argv of [
      ["backfill", "--major", "57", "--commit", "--upload-pack=touch /tmp/x"],
      ["backfill", "--major", "57", "--ref", "-q"],
      ["freeze", "--ref", "--plan-only"],
    ]) {
      const fake = makeFakeDeps({productionMajor: 58});
      let caught: unknown;
      try {
        await runDemoMajorCommand({argv, deps: fake.deps});
      } catch (error) {
        caught = error;
      }
      assert.match(String(caught), /must be a git revision/, argv.join(" "));
      assert.deepEqual(fake.gitCalls, [], `${argv.join(" ")} runs no git command`);
    }
  });
});

describe("runDemoMajorCommand freeze", (): void => {
  it("freezes nothing when production is already on the ref's major", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});

    await runDemoMajorCommand({argv: ["freeze", "--ref", "master"], deps: fake.deps});

    assert.deepEqual(fake.printed, []);
    assert.deepEqual(fake.runs, []);
  });

  it("deploys the last 57 commit to v57 and prints the alias when production was on 57", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 57});

    await runDemoMajorCommand({argv: ["freeze", "--ref", "master"], deps: fake.deps});

    assert.deepEqual(fake.printed, ["v57\n"]);
    assert.include(
      fake.gitCalls.find((args) => args[0] === "worktree" && args[1] === "add") ?? [],
      fake.shas["last-57"]
    );
    assert.equal(fake.runs.at(-1)?.args.join(" "), "scripts/ci/netlify-deploy.sh demo preview v57");
  });

  it("falls back to the first parent's major when production's manifest is unreadable", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: undefined});

    // ordinary-58's first parent is ui-58.0, also 58, so nothing freezes.
    await runDemoMajorCommand({argv: ["freeze", "--ref", "master"], deps: fake.deps});
    assert.deepEqual(fake.printed, []);

    // ui-58.0's first parent is last-57, so 57 freezes.
    const bumpSha = fake.shas["ui-58.0"];
    await runDemoMajorCommand({
      argv: ["freeze", "--ref", bumpSha, "--plan-only"],
      deps: fake.deps,
    });
    assert.deepEqual(fake.printed, ["v57\n"]);
    assert.deepEqual(fake.runs, [], "--plan-only builds and deploys nothing");
  });

  it("uses --previous-major over the production manifest", async (): Promise<void> => {
    const fake = makeFakeDeps({productionMajor: 58});

    await runDemoMajorCommand({
      argv: ["freeze", "--ref", "master", "--previous-major", "57", "--plan-only"],
      deps: fake.deps,
    });

    assert.deepEqual(fake.printed, ["v57\n"]);
  });
});
