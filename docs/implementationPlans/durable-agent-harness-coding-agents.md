# Durable agent harness, Phase 5: coding agents and malleability

**Status:** approved 2026-12-02
**Parent IP:** [durable-agent-harness.md](./durable-agent-harness.md) (approved; this file details its Phase 5)
**Issue:** #1503
**Branch:** `durable-agent-harness-coding-agents` (one PR)

The harness defines an `ExecutionEnv` interface (`exec`, `read`, `write`) but nothing
implements it, and the registry is fixed once `Harness.open` returns. This phase lets a
harness agent work on a real code checkout: a local Node environment for development and
trusted operators, a remote sandbox on Cloud Run Jobs for everything else, coding tools
with honest replay classes, and the ability to replace agents, tools and task code in a
running process without breaking calls already in flight. The proof is a coding agent
that fixes a failing test in a fixture repo even though its process is killed halfway.

## The idea

- **`ExecutionEnv` grows to what coding tools need:** `exec`, `read`, `write`, `edit`
  (exact replace), `list`, `stat`, plus `dispose()`. Paths are relative to the env root;
  anything escaping it throws.
- **Envs are per conversation (or root task), not per harness.** `Harness.open({env})`
  accepts an `ExecutionEnvProvider`. The env id is stored on the conversation (each turn
  is its own task, so a task memo would not reach turn 2) or, for a task with no
  conversation, on its root task. A resumed run reattaches to the same working copy.
- **`NodeExecutionEnv({root})`**: async spawn with `AbortSignal`, timeout, output cap and
  process-group kill. It runs model-chosen commands on the host, so it refuses to
  construct when `NODE_ENV=production` unless `allowInProduction: true` is passed (the
  sandbox worker passes it inside its own container).
- **`CodingTools`**: `read_file` (replay safe), `list_files` (safe), `write_file` (safe:
  same content, same result), `edit_file` (never), `bash` (never).
- **Remote sandbox, pull over HTTPS (D1).** `RemoteSandboxEnv` writes each operation as a
  durable `HarnessSandboxCommand` row. A sandbox session starts one Cloud Run Job
  execution running `terreno-sandbox-worker`. The worker long-polls `HarnessApp` sandbox
  routes with a per-session token (scoped to that session's commands only), runs each
  command with `NodeExecutionEnv`, heartbeats while it runs, and posts the result.
  - The Job's launch overrides are readable by anyone with run-viewer access, so they
    carry only a one-time bootstrap code; the worker exchanges it for the token.
  - The workspace is seeded from a source tarball the host uploads to the session, so the
    sandbox needs no git credentials. Changes come back through a `diff` operation whose
    full result is stored on the command row.
  - The worker never holds database or app credentials. A local-process launcher runs the
    same worker for tests and dev.
- **Hot-replace.** `harness.replace({registry})` swaps agents, tools, extensions and task
  versions atomically. A phase or tool call already running keeps the definition object it
  started with; the next phase or turn step resolves the new one. Task versions stay pinned.
- **Rejected:** the worker reading Mongo directly (credentials in every sandbox) and one
  Job execution per command (10–30 s per tool call); see D1.

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | `NodeExecutionEnv` with the extended `ExecutionEnv` (tracer) | none | ai harness | bun tests |
| T2 | Per-conversation env provider, reattached on resume | T1 | ai harness | bun tests |
| T3 | `CodingTools` with replay classes | T2 | ai harness | bun tests |
| T4 | Sandbox protocol: models, routes, bootstrap exchange, heartbeat, cancel, `RemoteSandboxEnv` | T2 | ai harness | supertest |
| T5 | `terreno-sandbox-worker` bin + local-process launcher | T4 | ai | process-layer smoke |
| T6 | Cloud Run Jobs launcher, runner image, Terraform module, CI checks | T5 | ai, terraform, CI | unit tests + CI `terraform validate` / `docker build` |
| T7 | Registry hot-replace | T3 | ai harness | bun tests |
| T8 | Acceptance: coding agent fixes a failing test after a crash | T3, T5 | ai | bun test (child process) |
| T9 | Docs and changelog | T6, T7, T8 | docs | docs-audit |

Dependency reasons: T2, T3 and T7 each edit `harness.ts` (T3 adds exports, T7 the replace
API), so they run in that order; T4 → T5 → T6 each add to `sandbox/sandbox.ts` and
`ai/package.json`.

Tracer: T1 cuts through `ExecutionEnv` → a real child process, the one seam every later
task builds on.
E2E: 2 specs (worker protocol over a real port, `http`; crash-and-fix acceptance,
`process`).
Regression: None — no hard-to-automate change; the real-GCP run is a one-time ⚠️
verification (H1), not a recurring case.
User guide: None — developer/operator-facing library and infra; no end-user screen.
Design: None — no UI.
Out of scope: other sandbox providers, git push from the sandbox, an admin screen for
sessions (see Expansions).
Open risks: Cloud Run Jobs cold start (≈10–30 s) is paid once per session, not per call;
an idle session holds a running Job task until its idle TTL (capped at the module's
`task_timeout`, default 1 h), billed for that time.
Elephant: the sandbox has open internet egress by default (a Cloud Run Job cannot restrict
it without a VPC connector), so a prompt-injected agent can send its workspace out. The
workspace holds only the tarball the host chose to upload; the module exposes VPC egress
as an option (Q3).

## Human prerequisites

- **H1.** One verification run on real GCP after the first release that contains the
  worker bin: apply the Terraform module to the
  terreno project, build and push the runner image, start a session from example-backend,
  confirm a command round-trips. Needs credentials with `run.jobs.create`
  (`GCP_SA_TERRENO` is viewer + some write and may lack it).

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| E1 | `ai/e2e/sandboxWorker.smoke.ts`, called from `ai/e2e/smoke.ts` | http | The compiled worker, started as a child process, exchanges its bootstrap code, polls a real `HarnessApp` on a free port, runs exec/read/write/edit/diff, and the env receives each result; a wrong token gets 401 | T5 |
| E2 | `ai/src/harness/codingAgent.acceptance.test.ts` | process | A scripted coding agent fixes the failing test in `ai/fixtures/failing-repo` through a sandbox worker; the API process is killed mid-run and restarted; the fixture's test passes at the end and `bash` is never re-run | T8 |

## Regression cases

None — no hard-to-automate change.

## User guide

None — no user-visible change; the audience is developers and operators.

## Design

None — no UI.

## Tasks

- [ ] **T1** — `NodeExecutionEnv` with the extended `ExecutionEnv`
  - Depends on: none
  - Files: ai/src/harness/executionEnv.ts, ai/src/harness/nodeExecutionEnv.ts, ai/src/harness/nodeExecutionEnv.test.ts, ai/src/harness/agentLoop.test.ts
  - Build: spawned commands get an allowlisted environment only (`PATH`, `HOME`, `LANG`, `TMPDIR`, plus the caller's `env`), never the parent's `process.env`. Extend the interface with `edit(path, {oldText, newText, signal})` (exactly one match or throw), `list(path, {signal}) → {name, type: "file" | "dir"}[]`, `stat(path) → {exists, type?, size?}`, `dispose()`. `NodeExecutionEnv({root, defaultTimeoutMs = 120000, maxOutputBytes = 1_000_000, env?, allowInProduction?})`: spawn in a new process group, kill the group on abort/timeout, cap stdout/stderr (truncation marker `…[truncated N bytes]`), resolve paths with `realpath` and reject escapes.
  - Seam: the class against a temp dir.
  - Interface: as above; errors carry `code`: `harness-env-path-escape`, `harness-env-edit-no-match`, `harness-env-edit-ambiguous`, `harness-env-timeout`, `harness-env-production`.
  - Cases:
    - `exec("echo", {args: ["hi"]})` → `{exitCode: 0, stdout: "hi\n", stderr: ""}`
    - `exec("sleep", {args: ["5"], timeoutMs: 100})` → rejects `harness-env-timeout` within 1 s; no `sleep` process remains in the group
    - abort signal during `sleep 5` → rejects; group killed
    - command printing 2 MB → stdout length ≤ 1,000,000 + marker
    - `read("../outside.txt")` → `harness-env-path-escape`; symlink inside root pointing outside → same
    - `edit` with 0 matches → `harness-env-edit-no-match`, 2 matches → `harness-env-edit-ambiguous`, file unchanged
    - `write("a/b/c.txt", "x")` creates parent dirs
    - `NODE_ENV=production` without `allowInProduction` → constructor throws `harness-env-production`; with it → constructs
    - parent has `MONGO_URI=x` → `exec("env")` output has no `MONGO_URI`
  - Blast radius: the fake envs in `agentLoop.test.ts` (`:275-298`, `:1006-1025`) implement the old interface → add the new methods to the fakes; suite stays green.
  - Skills: terreno-backend-api

- [ ] **T2** — Per-conversation env provider, reattached on resume
  - Depends on: T1
  - Files: ai/src/harness/executionEnv.ts, ai/src/harness/envProvider.ts, ai/src/harness/envProvider.test.ts, ai/src/harness/runtime.ts, ai/src/harness/agentLoop.ts, ai/src/harness/harness.ts, ai/src/harness/conversation.ts, ai/src/harness/models/harnessConversation.ts, ai/src/types/harness.ts
  - Build: `Harness.open({env})` accepts an `ExecutionEnv` (today's behavior) or `ExecutionEnvProvider {provide(ctx: {conversationId?, rootTaskId, envId?}): Promise<ExecutionEnv & {id: string}>; dispose?(envId: string): Promise<void>; idleTtl?: DurationLike}`. First use: conversation-owned tasks store `envId` on `HarnessConversation.envId` (new field with description); tasks with no conversation store it as root-task memo `terreno.env`. Every later phase, tool task, turn and resumed run calls `provide` with the stored id. Conversation envs are disposed by `conversation.close()` (new, idempotent) or after `idleTtl` (default 24 h) with no turn, checked by the runner's sweep; root-task envs when the root task ends.
  - Seam: a harness with a fake provider that records calls.
  - Interface: as above; `HarnessConversationHandle.close(): Promise<void>`.
  - Cases:
    - two conversations → `provide` called with no `envId` twice → two ids
    - turn 2 of conversation A calls `provide` with turn 1's id and its tool reads the file turn 1 wrote
    - lease-expiry resume mid-tool → `provide` called with the stored id (reattach)
    - root task with no conversation completes → `dispose` once with its id
    - conversation idle past `idleTtl` (fake clock) → `dispose` once; the next turn gets a new id
    - `close()` twice → `dispose` once
  - Blast radius: `rt.env` / tool `api.env` readers (agentLoop) → existing env tests pass a plain `ExecutionEnv` and stay green.
  - Skills: terreno-backend-api, mongoose-schema-safety, backend-test-env

- [ ] **T3** — `CodingTools` with replay classes
  - Depends on: T2
  - Files: ai/src/harness/codingTools.ts, ai/src/harness/codingTools.test.ts, ai/src/harness/harness.ts
  - Build: `codingTools({bashTimeoutMs?})` returns `read_file({path})`, `list_files({path})`, `write_file({path, content})`, `edit_file({path, oldText, newText})`, `bash({command, timeoutMs?})` using `api.env`. Missing env → tool result error `"No execution environment"`. `bash` returns `{exitCode, stdout, stderr}`, each truncated to 20,000 chars for the model with the marker. Export `codingTools` and `NodeExecutionEnv` from `@terreno/ai/harness`.
  - Seam: each tool's `execute` with a `NodeExecutionEnv` temp dir, and one agent turn.
  - Cases: each tool's happy path; `edit_file` ambiguous → error result to the model, turn continues; replay classes are exactly `read_file`, `list_files`, `write_file`: `safe`; `edit_file`, `bash`: `never`; lease expiry during `bash` → the model gets the interruption message and `exec` was called once (spy).
  - Blast radius: none (new tools).
  - Skills: terreno-backend-api

- [ ] **T4** — Sandbox protocol: models, routes, bootstrap exchange, heartbeat, cancel, `RemoteSandboxEnv`
  - Depends on: T2
  - Files: ai/src/harness/sandbox/models.ts, ai/src/harness/sandbox/routes.ts, ai/src/harness/sandbox/routes.test.ts, ai/src/harness/sandbox/remoteSandboxEnv.ts, ai/src/harness/sandbox/remoteSandboxEnv.test.ts, ai/src/harness/sandbox/sandbox.ts, ai/src/harness/harnessApp.ts, ai/src/types/harness.ts, ai/package.json, knip.jsonc
  - Build:
    - Models: `HarnessSandboxSession {status: starting | ready | closed, bootstrapCodeHash, bootstrapUsedAt, tokenHash, launcher, externalId, lastSeenAt, sourceFileId}`; `HarnessSandboxCommand {sessionId, seq, idempotencyKey, op: exec | read | write | edit | list | stat | diff, args, status: pending | claimed | done | failed | cancelled, result, claimedAt, heartbeatAt, cancelRequested}`. Every field has a description.
    - Lifetimes: a bootstrap code is valid for 10 minutes; a token is valid while the session is not `closed` or `lost`. Command rows and the source file are deleted 7 days after the session closes (TTL index on `closedAt`; the how-to states the retention).
    - Routes under `{base}/sandbox` (a listed exception to modelRouter actions, not in OpenAPI, like SSE): `POST sessions/:id/exchange` `{code}` → `{token}` once; `GET sessions/:id/source`; `POST sessions/:id/claim` (long-poll ≤ 25 s); `POST commands/:id/heartbeat` → `{cancel}`; `POST commands/:id/result`. Bearer = session token; codes and tokens stored as SHA-256 hashes.
    - `RemoteSandboxEnv` (new subpath `@terreno/ai/harness/sandbox`, entry `sandbox/sandbox.ts`): each op inserts a command (idempotency key `<taskId>:<step>:<n>`) and awaits the result via change stream with the op timeout. `uploadSource(tarball: Buffer)` stores it (GridFS). `diff()` returns the full `git diff`. No heartbeat for 60 s on a claimed command → `harness-sandbox-lost`. An aborted op sets `cancelRequested`; the next heartbeat answers `{cancel: true}`; the env rejects `harness-sandbox-cancelled`.
  - Seam: supertest on the routes; `RemoteSandboxEnv` with a scripted fake worker over supertest.
  - Interface: exchange → `200 {token}` | `401`; claim → `200 {command: {id, op, args}}` | `204`; heartbeat → `200 {cancel: boolean}`; result `{ok: true, value} | {ok: false, error}` → `204`; source → `200` tarball. Missing/wrong/expired token → `401`; a valid token used on another session's id or command (claim, heartbeat, result, source) → `404`.
  - Cases:
    - exchange then claim works; reusing the code → 401; a code older than 10 minutes → 401; claim after the session is `closed` → 401
    - a closed session's commands and source are removed after the 7-day TTL (TTL index exists on `closedAt` with `expireAfterSeconds: 604800`)
    - `env.exec` → row `pending` → claim returns it → result → env resolves with the value
    - same idempotency key twice → one row
    - 90 s command with heartbeats every 15 s (fake clock) → succeeds
    - claimed, no heartbeat for 60 s → env rejects `harness-sandbox-lost`
    - env abort → next heartbeat returns `{cancel: true}` → env rejects `harness-sandbox-cancelled`, row `cancelled`
    - claim with nothing pending → 204 after the long-poll window (fake clock)
    - result posted with another session's token → 404; no token → 401
    - collections contain no plaintext code or token
    - `diff` result of 200,000 chars stored and returned whole
  - Blast radius: `HarnessApp.register` mounts new routes → existing HarnessApp route tests unchanged.
  - Skills: terreno-backend-api, mongoose-schema-safety, backend-test-env

- [ ] **T5** — `terreno-sandbox-worker` bin + local-process launcher
  - Depends on: T4
  - Files: ai/src/sandboxWorker/worker.ts, ai/src/sandboxWorker/cli.ts, ai/src/sandboxWorker/worker.test.ts, ai/src/harness/sandbox/localProcessLauncher.ts, ai/src/harness/sandbox/sandbox.ts, ai/package.json, ai/e2e/sandboxWorker.smoke.ts, ai/e2e/smoke.ts
  - Build: `remoteSandboxProvider({launcher, source: (ctx) => Promise<Buffer>, idleTtl?})` implements T2's `ExecutionEnvProvider`: `provide` with no id creates a session, uploads the source, mints the bootstrap code and calls `launcher.start`; `provide` with an id returns that session's env, or, when the session is `lost` (no claim or heartbeat for 90 s), starts a new session from the source and makes the first op reject with `harness-sandbox-lost` so the model learns the workspace was reset; `dispose` closes the session and calls `launcher.stop` once. Bin `terreno-sandbox-worker --api <url> --session <id>` reads the bootstrap code from `TERRENO_SANDBOX_BOOTSTRAP`, exchanges it, downloads and unpacks the source, then loops claim → run with `NodeExecutionEnv({allowInProduction: true})` → heartbeat every 15 s (kill the process group on `cancel: true`) → post result; exits 0 when the session is closed. `SandboxLauncher {start(session): Promise<{externalId}>; stop(externalId): Promise<void>}`; `LocalProcessSandboxLauncher` spawns the bin with only `PATH`, `HOME` and `TERRENO_SANDBOX_BOOTSTRAP` in its environment. `ai/e2e/smoke.ts` runs the worker smoke (worker part ≤ 10 s).
  - Seam: worker loop against a fake API; E1 over a real port.
  - Cases: provider: no id → one session, one source upload, one `start`; with the id → no new `start`; `lost` session → new session and the first op rejects `harness-sandbox-lost`; `dispose` → session `closed`, `stop` once; the spawned worker's environment has no `MONGO_URI` when the parent has one; fake API sequence exchange → source → claim → exec → heartbeat → post; `cancel: true` → child process group killed; E1; `closed` → exit 0; network error → retries with backoff 1/2/4 s and posts each result once (idempotent on command id).
  - Skills: terreno-backend-api

- [ ] **T6** — Cloud Run Jobs launcher, runner image, Terraform module, CI checks
  - Depends on: T5
  - Files: ai/src/harness/sandbox/cloudRunJobsLauncher.ts, ai/src/harness/sandbox/cloudRunJobsLauncher.test.ts, ai/src/harness/sandbox/sandbox.ts, ai/sandbox/Dockerfile, terraform/modules/cloud_run_sandbox_job/main.tf, terraform/modules/cloud_run_sandbox_job/variables.tf, terraform/modules/cloud_run_sandbox_job/outputs.tf, terraform/README.md, .circleci/config.yml, .circleci/continue-config.yml, scripts/ci/circleci-concurrency.test.ts, docs/how-to/run-coding-agents-in-a-sandbox.md
  - Build: `CloudRunJobsSandboxLauncher({project, region, job})` calls Cloud Run Admin API v2 `POST https://run.googleapis.com/v2/projects/<p>/locations/<r>/jobs/<job>:run` through `google-auth-library` (already a direct dependency of `ai`), with container overrides `args: ["--api", url, "--session", id]` and env `TERRENO_SANDBOX_BOOTSTRAP` only; `stop` cancels the execution. Module: the job (no ingress; open egress by default; optional `vpc_connector` and `vpc_egress = "ALL_TRAFFIC"` variables; `task_timeout` default `3600s`, and `remoteSandboxProvider`'s `idleTtl` must not exceed it), its own service account with no roles, and `roles/run.jobsExecutorWithOverrides` plus `run.executions.cancel` for the API's runtime SA on that job. The image is built from the workspace (`bun pm pack` of `ai`), not the published package. CI: a new non-GCP job `sandbox-image` in `continue-config.yml`, path-filtered in `config.yml` on `ai/sandbox/**`, `ai/src/sandboxWorker/**` and `terraform/modules/cloud_run_sandbox_job/**`, runs `terraform validate` on the module, `docker build ai/sandbox`, and `docker run <image> terreno-sandbox-worker --help`.
  - Seam: launcher with a fake HTTP transport.
  - Cases: exact request URL, method, and override body; override env contains the bootstrap code and not the session token; neither value appears in logger output (spy); `stop` sends the cancel request for the stored execution name; CI `sandbox-image` job green, and its `--help` run prints the usage line.
  - Skills: deploy-gcp, terreno-backend-api

- [ ] **T7** — Registry hot-replace
  - Depends on: T3
  - Files: ai/src/harness/registry.ts, ai/src/harness/harness.ts, ai/src/harness/hotReplace.test.ts, ai/src/harness/runtime.ts, ai/src/harness/agentLoop.ts
  - Build: the guarantee is per process: on a multi-instance deployment each instance replaces on its own, and the docs state the rollout rule (deploy the new code everywhere, keep old `name@version`s registered until no run uses them). `harness.replace({registry})` validates the new registry with the same rules as `open` (including in-flight `name@version`), then swaps the agent, extension and definition maps in one assignment. A running phase holds the definition captured at phase start; a tool task captures its tool at task start; turns resolve agent, extensions and tools per step.
  - Seam: a running harness with gated phases and tools.
  - Cases: replace a tool mid-call → the running call finishes with the old `execute` (spy), the next step uses the new one; replace a task version mid-phase → that phase finishes on old code, the next phase runs the new registry's object for the same pinned `name@version`; replace dropping an in-flight `name@version` → throws `harness-not-registered`, old maps still in use; two concurrent `replace` calls → the later one wins and no lookup sees a mix (assert the three maps come from the same call).
  - Skills: terreno-backend-api

- [ ] **T8** — Acceptance: coding agent fixes a failing test after a crash
  - Depends on: T3, T5
  - Files: ai/src/harness/codingAgent.acceptance.test.ts, ai/fixtures/failing-repo/package.json, ai/fixtures/failing-repo/sum.ts, ai/fixtures/failing-repo/sum.fixture-test.ts
  - Build: E2. The fixture lives outside `ai/src` (bun's test root), and its test file uses a name no runner discovers; the acceptance test copies it to a temp dir, renames the test to `sum.test.ts`, and uploads it as the session source. A scripted mock model runs read → edit → bash `bun test`; the API child process is SIGKILLed after the edit commits and restarted; the agent then runs the test and finishes.
  - Cases: final `bun test` in the sandbox exits 0; `edit_file` applied once; `bash` call count equals the script's (no replay); the trace has an interruption span.
  - Skills: backend-test-env

- [ ] **T9** — Docs and changelog
  - Depends on: T6, T7, T8
  - Files: docs/reference/ai-harness.md, docs/explanation/durable-agent-harness.md, docs/explanation/model-router-actions.md, docs/how-to/run-coding-agents-in-a-sandbox.md, changelog/unreleased/harness-coding-agents.md, docs/tasks/durable-agent-harness.md
  - Build: reference for every new export; explanation "Execution environments and sandboxes" (pull protocol, bootstrap exchange, trust boundary, egress); how-to for local and Cloud Run setup; mark 5.1–5.3 done in the parent task list.
  - Cases: none (untestable: prose); the `docs-audit` skill reports no undocumented harness export.
  - Skills: update-docs

## Assumptions

- `google-auth-library` (already a direct dependency of `ai`) signs Cloud Run Admin API
  calls; no `@google-cloud/run` dependency.
- The sandbox routes are a listed exception to modelRouter actions (a worker protocol with
  its own token, like SSE and webhooks).
- The runner image is built from the workspace's packed `@terreno/ai` plus `git` and `bun`.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q1 | Should `NodeExecutionEnv` refuse to start in production? | Yes: throw unless `allowInProduction: true` | It runs model-chosen commands on a host that may hold PHI | Warn only: drop the throw and its case | T1 |
| Q2 | Should the sandbox be able to push to git? | No; the host uploads a source tarball and reads changes back with `diff` | Credentials in the sandbox are the risk D1 avoids | Add a scoped deploy-key option | T4, T5 |
| Q3 | Restrict sandbox egress by default? | No; open egress with an optional VPC connector variable | A connector costs money and setup, and `bun install` needs npm | Default to VPC-only egress; the how-to adds connector setup | T6 |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Other sandbox providers (E2B, Docker, Fly Machines) | Launcher is an interface | S each | T5 |
| X2 | Git push / PR creation from the sandbox | Q2 | M | T6 |
| X3 | Admin screen for sandbox sessions | Operators will want to see them | M | T4 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 (durable) | How does the harness drive a Cloud Run Jobs sandbox? | Pull over HTTPS with a per-session token (2026-12-02) | T4–T6 |
| D2 | Sandbox provider | Cloud Run Jobs container (2026-10-02) | T6 |
| D3 | One PR per phase | Yes (2026-12-01) | This IP ships alone |
| D4 | Build order | 3 → 4 → 5 → 6 (2026-12-02) | This phase is built third |

## Sign-off

Status: approved 2026-12-02 (chat)
Cut: 2 rounds, 20 findings: 20 fixed, 0 moved, 0 rebutted
