# Durable agent harness (#1503): handoff and lessons

Written 2026-12-18 to restart Phase 4 cleanly. This branch holds only this file.

## Where things stand

The epic is #1503. It has six phases, each with an approved implementation plan (IP) under `docs/implementationPlans/`:

| Phase | IP | State |
|---|---|---|
| 2, 3 | `durable-agent-harness.md`, `durable-agent-harness-long-context.md` | Merged (#1768, #1779); #1781 merged too |
| 4: durable chat | `durable-agent-harness-durable-chat.md` | Built and in review on branch `durable-agent-harness-durable-chat`. No PR yet |
| 5: coding agents | `durable-agent-harness-coding-agents.md` | Not started |
| 6: Claude Code backend | `durable-agent-harness-claude-code-backend.md` | Not started. Covers local login and `auth: "local"`: a session the user signed into outside Terreno, not OAuth |

The Phase 4 branch is large:
- 553 commits on master `3f3a7c3c5`.
- 378 files changed: +75,340 / −3,467.
- Most of it is in `ai/` (210 files). The rest is spread over example-frontend, changelog, example-backend, api, syncdb, docs, blocks and ui.

Its last commit is `74547e001`, and a backup ref is at `refs/backup/durable-agent-harness-durable-chat`. Nothing on the branch was ever opened as a PR.

The branch's IP holds decisions D1–D86, and every approved public API change is recorded in its sign-off section. Read that before reusing any of it.

## What Phase 4 is

`/gpt/*` chat moves onto the durable harness engine:
- Turns survive a process restart, with leases, recovery, bounded abort and a forced stop that saves the reply first.
- Resumable SSE streams with frame ids and `Last-Event-ID`.
- Ask/answer, approvals, attachments and downloads.
- Per-request API keys held only in memory (D4).
- The client mints the chat id (D7).
- `/gpt/*` stays as a facade over both engines.

The legacy engine stays for rollback. The client is `useGptConversation` in `@terreno/syncdb`, and `example-frontend` (`app/(tabs)/ai.tsx`) is its demo.

## How it went

Build order was 3 → 4 → 5 → 6. Phase 4 was built, then put through brewery's two-reviewer loop (Claude and Codex) under the instruction "fix every blocking finding until clean".

Blocking findings per review round:

| Round | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Blocking | 12 | 12 | 12 | 12 | 12 | 14 | 15 | 11 | 11 | 9 | 8 | 9 | 11 |

- **Claude reviewer:** 0 blocking in rounds 15–18, and again in rounds 23–26.
- **Codex:** found 8–11 new blocking issues every round. This is the clearest result of the whole effort: **the loop did not converge.** Twelve rounds of fixes left the count about where it started.
- **Fresh-context pre-gate:** an adversarial reviewer run before each round found 0–2 blocking issues. In rounds 24–25 it found none, yet Codex then found 9 and 11. So the pre-gate was not a good stand-in for Codex.

## The issues that kept coming back

Every round's findings fell into the same few classes. Fixes to one instance moved the bug, or the fix itself became the next finding.

1. **PHI and secrets in logs, error tracking, spans and error bodies.**
   - **Path to the final rule:** per call-site wrappers, then `safeHandler`/`safeAction`, then a shape-based "looks like a code" rule, then provenance (`publicDetail`, `chatError`, registered kinds), then a `publicModelRouter` wrapper with `transformError` on every `@terreno/ai` router.
   - **Each step missed something:** a router, a hook path, titles, `meta.fields`, or host text that happened to look like a code.
   - **Lesson:** decide by where the text came from, not by how it looks, and enforce it with the compiler or lint from day one.
2. **"Was this prompt accepted or refused?"** The answer was decided in several places: return values, frame order, the inner versus the outer catch. Each round found another path.
   - **Final design:** the durable engine always sends `refused: true|false`, decided from what is actually saved (`isRequestRecorded`).
   - **Lesson:** a wire fact like this needs one source of truth on the server and one classifier on the client from the start.
3. **Which account a send goes out under.** Token and user read separately, an adoption latch, a provider swap, a failed first lookup.
   - **Fix:** `getAuthSnapshot()`, plus each send carrying its own lookup.
   - **Lesson:** model the account as one state machine, then property-test it.
4. **Chat delete across mixed fleets** (harness instances, legacy-only instances, JobsRunner-only, full rollback).
   - **What happened:** the delete fencing grew tokens, sweeps, backoff, operator paths and fleet guessing. Round 23's "fleet-aware" rule was itself the source of four round-24 findings.
   - **Lesson:** design the simplest rule that holds for every fleet shape before writing code.
5. **Legacy-engine duplicate protection.** Master's legacy path has none: a retried send always runs twice.
   - **What the branch added:** request claims, `isHeld`, `unlessStreamId`, `send-superseded`, a failure marker, claim-state waits and a saved-chat read. Codex grades against these as the D86 promise, so each addition created new findings.
   - **Decision 2026-12-18:** keep hardening, chosen over freezing at what is built now.
6. **Resume and view correctness:** frame ids, reserved seq slots, inline images twice, rating indexes, and downloads on the wrong turn or result (four rounds in a row).
7. **Flaky tests under load.** 300–400 ms test leases expired under suite load. Fixed with long leases, lapsing a dead process's lease on purpose, and gates instead of polling (`ai/src/tests/harnessLeases.ts`). Several test files still use short leases.

## Process lessons

- **Scope was too big for one PR.** At 75k lines, every review round finds new surface. Split Phase 4 into separately mergeable slices with narrower contracts:
  1. durable engine behind the facade, durable path only;
  2. resume and frame ids;
  3. asks, approvals and files;
  4. delete across fleets;
  5. legacy duplicate protection, or leave legacy at master parity.
- **Write fewer promises.** Codex grades against the IP's own decision text. Each D-decision that promised a guarantee (D82–D86) became a checklist of new findings. Promise only what is enforced and tested.
- **"Gaps" sections become next round's findings.** Agent reports listed known gaps, and those reappeared as blocking. In a fix round, either close every gap or narrow the decision text in the same commit.
- **Choke points that work:** compiler types (`ClientIdLogToken`, `FixedText`) and Grit/Biome rules (`ai/biome/*.grit`). The seeded property test for the client hook (`useGptConversation.property.test.tsx`) caught real bugs every round it was extended.
- **Choke points that didn't:** per call-site fixes, shape heuristics, and patches that added a branch instead of removing one.
- **Approvals:** batching public API and behavior changes into one question per round worked. The rule was that parity, security and PHI fixes are pre-approved and anything else needs approval.
- **A one-reviewer pre-gate isn't enough.** Run Codex itself, or the same two-reviewer setup, on each slice early, while it is small.

## Environment lessons

| Area | What to know |
|---|---|
| Mongo | ai tests need the replica-set Mongo (`127.0.0.1:27018/?replicaSet=rs0`, set by `TERRENO_TEST_MONGODB_URI`) and `TERRENO_TEST_SHARDS=1`. Run one ai test process at a time: parallel processes share a database and flake. |
| Test environment | example-backend tests and `check:new-file-coverage` must run without that URI exported. |
| Gate history | `check:new-file-coverage` last passed cleanly at `03d6fe319`, in round 22. Later it was blocked by unrelated uncommitted `ui/` changes in the working tree. Run gates in a clean `git worktree` at HEAD. |
| e2e | `cd ui && bun run compile`, export the web build, serve on 8082, then run `frontend:e2e` on `ai-chat.spec.ts` and `ai-chat-harness.spec.ts` with `--timeout=240000`. The baseline is 43/43. Starting the backend by hand avoids 503s while it boots. |
| SDK | Regenerating needs the backend started with `MCP_OAUTH_ENABLED=true PUBLIC_API_URL=http://localhost:4000 MCP_OAUTH_CONSENT_URL=http://localhost:8082/oauth/consent`, then `bun run sync-sdk && bun run sdk`. |
| Brewery review loop | `brewery answer <slug> "retry: …"` runs a round. Findings are in `.terreno/brewery/<slug>/steps/*-review-*.result.json`. Kill the process group after both reviews finish. |
| Git housekeeping | `refs/remotes/origin/api-foundations` is a bad ref, and `.git/gc.log` blocks auto-gc. Neither has been fixed. |
| Stash | `stash@{0}` belongs to the user; leave it alone. |
| Follow-up issue | #1809: legacy sensitive AIRequest logging. |

## Recommended restart

1. Reread `durable-agent-harness-durable-chat.md`, keeping the decisions and approvals that still hold.
2. Cut Phase 4 into slices. Each slice gets its own short IP with only the guarantees it enforces.
3. For each slice, reuse code from `durable-agent-harness-durable-chat` (or the backup ref) by cherry-picking or porting whole files, not by replaying history.
4. From the first commit: provenance-based error text enforced by lint, one acceptance source of truth, one account state machine, and property tests for the client hook.
5. Run both reviewers on each slice while it is small, and merge each slice when it is clean.
6. Then Phase 5, then Phase 6.
