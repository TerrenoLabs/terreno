# Run tests with CircleCI Smarter Testing and chunk

Package tests can run through `circleci testsuite`, CircleCI's Smarter Testing runner. Locally
it runs only the test files your change affects (test impact analysis). In CI it runs the full
suite of a package that changed only because an upstream package changed, and uploads results
to the job's **Tests** tab.

## Do now: run the tests your change affects

1. Install the CircleCI CLI (macOS: `brew install circleci`; Linux:
   [cli.circleci.com](https://cli.circleci.com/)), then the extension:
   `circleci extension install testsuite`. About 1 minute.
2. Install chunk: `brew install CircleCI-Public/circleci/chunk`, or download a release from
   [chunk-cli](https://github.com/CircleCI-Public/chunk-cli/releases).
3. From the repo root, run one package or all of them:

```bash
chunk validate               # install, compile, then every package in .chunk/config.json
chunk validate test-blocks   # one package; needs compiled dist/ (run `bun run compile` first)
```

A package's tests import sibling packages from their compiled `dist/`, so `chunk validate`
compiles the workspace before any test command. When you run one package's command, compile
first after you pull or switch branches.

The first run in a package runs and then analyzes every test file once: blocks takes 6 s, api
about 25 minutes (9 minutes to run, 15 to analyze 188 files one at a time). Later runs run and
analyze only the files your change affects. The chunk commands time out after 60 minutes.

Without chunk, run the same command from the package directory:

```bash
cd blocks
circleci testsuite run "blocks-impacted" --local --analyze-tests=impacted
circleci testsuite run "blocks-impacted" --local --run-tests=all       # every test file
circleci testsuite run "blocks" -t 'src/asks/'                          # files matching a regexp
```

Local runs never cost CircleCI credits. They need no CircleCI account or token.

## What is set up

| Piece | Where | What it does |
| --- | --- | --- |
| Suites | `<package>/.circleci/test-suites.yml` | Two suites per package. `<package>` runs in CI with free features only. `<package>-impacted` adds test impact analysis for local runs |
| Bun adapter | `scripts/ci/testsuite/bunAtoms.ts` | `discover`, `run`, and `analysis` commands for the suites. The testsuite CLI has no Bun runner |
| Package flags | `scripts/ci/testsuite/packages.ts` | Each package's `bun test` flags and environment, checked against its `test:ci` by `packages.test.ts` |
| CI mode | `scripts/ci/testsuite/testMode.ts` | Picks `coverage` or `testsuite` for each package CI job |
| chunk | `.chunk/config.json` | One local `test-<package>` command per package |
| Local data | `.circleci/impact-*.json`, `.circleci/state-*.json` | Impact data and selection state, git-ignored |

Suites cover `api`, `blocks`, `ui`, `syncdb`, `admin-backend`, `admin-frontend`, `ai`, `comms`,
`jobs`, and `mcp-server`. A test atom is a test file path relative to the package
(`src/errors.test.ts`): the `file` attribute Bun writes in JUnit. Isolated files
(`*.isolated.ts(x)`) each run in their own `bun test` process, and the other files split across
`TERRENO_TEST_SHARDS` processes with Bun's `--shard`, the same as `test-shards.ts`.

## CI: coverage for changed packages only

Each package CI job (`api-ci`, `blocks-ci`, and so on) runs `decide_test_mode` first.

- **`testsuite`**: every changed file sits in another workspace package (for example, a
  `blocks` change triggers `ai-ci` and `ui-ci`), in the package's own
  `.circleci/test-suites.yml`, or under `docs/` or `changelog/`. The job runs
  `circleci testsuite run "<package>"`: every test file, no coverage gate, results on the
  Tests tab.
- **`coverage`**: anything else. That includes the package's own files, root config, CI
  scripts, `bun.lock`, the branch `master`, nothing changed since master (tag builds, manual
  pipelines), or a diff that could not be read. The job runs `bun run test:coverage` (95% line
  and function coverage for that package), uploads to Codecov, and runs the 90% new-file gate.
  Nothing changes from before.

`api` splits across jobs (see `docs/explanation/test-sharding.md`). In `testsuite` mode, every node
of `api-tests` runs `circleci testsuite run "api"`, which splits the test files across the
nodes, and `api-ci` skips the coverage merge and new-file gate.

The rule needs positive evidence for `testsuite`, so a file it does not recognize keeps the
gate.

`bun run prepush` still runs `test:coverage` for every triggered package, so it is stricter
than CI here.

## Why test impact analysis is local only

Bun's coverage records only the package's own files. Sibling packages are imported from their
compiled `dist/` without sourcemaps, so the impact data for `ai` has no edge to any `blocks`
source file. In the CI jobs that skip the coverage gate, the ones triggered by an upstream
change, test impact analysis would select no tests at all, or every test (billed per test file,
no time saved) if upstream directories went into `full-test-run-paths`. Inside one package the
data is accurate, so local runs use it. CI suites stay on the free features: test splitting by
timing, rerun of only failed tests, and test uploads.

## Check a suite

```bash
cd ai
circleci testsuite doctor "ai" --json
circleci testsuite doctor "ai-impacted" --json
```

A change to a preload file listed in `bunfig.toml`, or to `bunfig.toml`, `package.json`, or
`tsconfig.json`, runs every test on the `-impacted` suite: coverage records no edges to those
files.

Every check should pass. Doctor reads `.circleci/continue-config.yml`, so the `<package>`
suites pass `CircleCI config runs the test suite`. The warning on `-impacted` suites is
expected: CI does not run them. A run check that times out under load (several doctors at once)
passes when run alone.

## Related

- [Run tests locally](run-tests-locally.md)
- [Test sharding](../explanation/test-sharding.md)
- [CircleCI](circleci.md)
