# Durable agent harness, Phase 6: Claude Code model backend

**Status:** draft
**Parent IP:** [durable-agent-harness.md](./durable-agent-harness.md) (approved; this file adds Phase 6 at the owner's request, 2026-12-02)
**Issue:** #1503
**Branch:** `durable-agent-harness-claude-code` (one PR)

Every harness agent calls models through the Vercel AI SDK with an API key. The owner
asked that the harness "both supports running the commands directly against APIs but
also supports running claude command line so we can support subscriptions logins". This
phase adds a second agent backend, `claude-code`, that drives Claude Code through the
Claude Agent SDK, so an agent can run on a Claude subscription login (provisioned
headless with `claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`) or on an API key. It keeps
what the harness promises: durable turns, harness tools with their replay rules and
hooks, spans with usage and cost, steering, abort and crash resume. The API backend stays
the default and is unchanged.

## The idea

- **Backend per agent.** `defineAgent({backend})`: `"api"` (default, today's agent loop)
  or `claudeCode({auth, builtInTools?, maxTurns?})` from the new subpath
  `@terreno/ai/harness/claudeCode` (entry file `claudeCode/claudeCode.ts`). The agent's
  own `model` names the Claude model (`provider: "anthropic"`); `fallbackModels` are
  rejected for this backend. Importing
  `@terreno/ai` or `@terreno/ai/harness` never loads the Agent SDK, an optional peer
  (`@anthropic-ai/claude-agent-sdk`), like `@terreno/jobs` for the JobsRunner.
- **One session per conversation.** The SDK session id lives on the conversation
  (`HarnessConversation.backendSession {kind, sessionId, startedAtSeq}`). The first turn
  starts a session seeded with the harness context history. Later turns `resume` it and
  send only the new input. A newer context boundary (Phase 3 compaction or reset), or a
  missing session file, starts a new session seeded from history.
- **One turn = one SDK `query()` in the turn's request phase.** Claude Code runs its own
  tool loop inside that call. The harness transcript stays the source of truth. Every
  assistant message, tool call and tool result the SDK streams is committed as
  `HarnessMessage` rows keyed by the SDK message `uuid` (so a resumed stream never commits
  a row twice). Partial text becomes `delta` events, and the final `result` message's
  usage and `total_cost_usd` land on the LLM span.
- **Harness tools run inline, recorded per call (K1).** A live `query()` cannot park for a
  durable child task, which could wait hours for an approval. The agent's harness tools
  are exposed with an in-process MCP server (`createSdkMcpServer`). Each MCP call runs the
  tool inside the request phase: `beforeTool` / `afterTool` hooks and wraps, a TOOL span,
  and two memo keys per call, `claudeCode.tool.<id>.started` before `execute` and
  `claudeCode.tool.<id>.result` after (memos are first-write-wins, so one key cannot hold
  both). On resume, a recorded result is returned without running; a `never` tool that
  started without a result returns the interruption error; a `safe` tool runs again. When
  a turn has to reseed (a new session, so the model issues new ids), every interrupted call
  is written into the seed as a tool call with its interruption result, so the model sees
  it and does not re-ask. Tools behind an
  approval (`approvalGate`, `needsApproval`) are rejected for this backend at definition
  time (Q2).
- **Built-in Claude Code tools are off unless allowlisted.** Options are `tools: []` plus
  `strictMcpConfig: true`, and a `canUseTool` callback allows only `mcp__harness__*` and
  the agent's `builtInTools` allowlist. An allowlisted built-in (`Read`, `Edit`, `Bash` …)
  runs with `cwd` set to the conversation's local `NodeExecutionEnv` root (Phase 5).
  `canUseTool` denies a built-in `tool_use` id that was already recorded, so a resumed
  turn never re-runs an interrupted `Bash`.
- **Auth, explicit.** `auth: {kind: "apiKey"}` (reads `ANTHROPIC_API_KEY`) or
  `{kind: "subscription"}` (reads `CLAUDE_CODE_OAUTH_TOKEN`). The child process env is
  built from scratch. With `subscription`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and
  the cloud-provider switches are removed (they would silently win), and `--bare` is never
  used (it ignores OAuth).
- **Local transcripts and traffic.** Claude Code writes its own transcript under
  `CLAUDE_CONFIG_DIR`. Each conversation gets its own directory, deleted when the
  conversation closes or idles out, and the child env sets
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_TELEMETRY=1`.
- **Policy and PHI guard (Q0).** Anthropic's Agent SDK docs: "Unless previously approved,
  Anthropic does not allow third party developers to offer claude.ai login or rate limits
  for their products." A personal subscription is also not covered by an organization's
  BAA. So `auth: subscription` is the operator's own credential for agents the operator
  runs, and it refuses to start when `NODE_ENV=production` unless
  `allowSubscriptionInProduction: true` is passed (the operator confirms no end users and
  no PHI). The harness never offers claude.ai login to an app's users.
- **Rejected:** a `LanguageModel` adapter that shells out per model request (Claude Code
  cannot return raw tool calls for tools it does not run), spawning `claude -p` by hand
  (the Agent SDK wraps the same binary with typed messages, `resume`, `sessionId` and
  in-process MCP), and ending the query on every tool call to park it (it re-asks the model
  after each tool and loses Claude Code's own loop).

## The plan

| # | Task | Depends on | Lands in | Proves it |
| --- | --- | --- | --- | --- |
| T1 | `claudeCode()` backend: a text turn through an injected `query` (tracer) | none | ai harness | bun tests |
| T2 | Auth modes, child environment and production guard | T1 | ai harness | bun tests |
| T3 | Harness tools over in-process MCP, recorded per `tool_use` id | T2 | ai harness | bun tests |
| T4 | Streaming deltas, steering, abort, `maxSteps` → `maxTurns` | T3 | ai harness | bun tests |
| T5 | Conversation session, resume, reseed and message idempotency | T4 | ai harness | bun tests |
| T6 | Built-in Claude Code tools on the conversation's env, opt-in | T5 | ai harness | bun tests |
| T7 | Live opt-in test, example operator agent, docs, changelog | T6 | ai, example-backend, docs | live test (opt-in) + docs-audit |

Dependency reason: T1–T6 each extend the same request-phase integration in
`claudeCode/backend.ts`, so they land in order; each stays one roast-able behavior.

Tracer: T1 cuts from `defineAgent({backend: claudeCode(...)})` through a turn task to a
committed assistant message, with the SDK's `query` replaced by a scripted fake.
E2E: None — the SDK process boundary is faked in bun tests; a real CLI run is the opt-in
live test (T7) plus H1.
Regression: None — no hard-to-automate change.
User guide: None — developer/operator-facing.
Design: None — no UI.
Out of scope: offering claude.ai login to end users (Q0), approval-gated tools on this
backend (Q2), other CLIs (see Expansions).
Open risks: the CLI's message schema can change between versions; the backend pins a
minimum SDK version and maps unknown message types to a logged no-op.
Elephant: Claude Code sessions live on the local disk of the process that ran them
(`~/.claude/projects/…`), so on the multi-instance `JobsRunner` a later turn usually lands
on a machine without the session and takes the reseed path (T5). The transcript is kept,
but Claude Code's own hidden context is not.

## Dependencies

- Phase 3 ([long context](./durable-agent-harness-long-context.md)) must be merged first:
  T1 and T5 seed sessions from its `loadContextHistory` (Phase 3 T1) and react to its
  boundaries.
- Phase 5 ([coding agents](./durable-agent-harness-coding-agents.md)) must be merged
  first: T6 needs its per-conversation `NodeExecutionEnv` (Phase 5 T2).

## Human prerequisites

- **H1.** Run the live test once with a real subscription token
  (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`) and once with an API key, on a
  machine where the SDK can run the `claude` binary. CI never has these.

## E2E tests

None — the Agent SDK process boundary is replaced by a scripted fake in bun tests (the
repository's mock-model pattern); the real CLI is exercised by the opt-in live test in T7
and H1.

## Regression cases

None — no hard-to-automate change.

## User guide

None — no user-visible change; the audience is developers and operators.

## Design

None — no UI.

## Tasks

- [ ] **T1** — `claudeCode()` backend: a text turn through an injected `query`
  - Depends on: none
  - Files: ai/src/harness/claudeCode/backend.ts, ai/src/harness/claudeCode/backend.test.ts, ai/src/harness/claudeCode/claudeCode.ts, ai/src/harness/claudeCode/fakeQuery.ts, ai/src/harness/claudeCode/appendMessages.ts, ai/src/harness/agentLoop.ts, ai/src/harness/defineAgent.ts, ai/src/harness/conversation.ts, ai/src/harness/models/harnessConversation.ts, ai/src/types/harness.ts, ai/package.json, knip.jsonc
  - Build: `HarnessAgentBackend = "api" | HarnessClaudeCodeBackend`. `claudeCode({auth, builtInTools?, maxTurns?, query?})`; `defineAgent` with this backend requires `model.provider === "anthropic"` and throws `harness-claude-code-model` on `fallbackModels`. Mid-stream writes go through a fenced `appendMessages({task, messages})` seam: one transaction that checks the task's lease token, allocates `seq`, and upserts on `externalId`. `query` defaults to the SDK's, imported lazily from the optional peer. When the conversation's agent snapshot has a `claude-code` backend, the request phase calls `runClaudeCodeRequest` instead of the AI SDK path: prompt = rendered `loadContextHistory` + new input; consume the stream; commit assistant messages; LLM span `{provider: "claude-code", model, usage: {inputTokens, outputTokens}, costUsd: total_cost_usd}`. Package `exports` gains `./harness/claudeCode`.
  - Seam: a turn on a conversation whose agent uses `claudeCode({query: fakeQuery(script)})`.
  - Interface: `fakeQuery(script: SDKMessage[][])` returns an async generator per call, in order, and records each call's options; turn result `{finishReason: "stop", text, steps: 1}`.
  - Cases:
    - script `system/init(session_id "s1")` → `assistant(text "hi")` → `result(success, usage {input_tokens 10, output_tokens 2}, total_cost_usd 0.001)` → turn completes with text `"hi"`, one assistant message, span usage 10/2 and cost 0.001
    - `result` with `is_error: true, result: "boom"` → turn fails with error `"boom"`
    - the conversation snapshot stores the backend config (`kind: "claude-code"`, model)
    - importing `@terreno/ai` and `@terreno/ai/harness` loads no module from `@anthropic-ai/claude-agent-sdk` (module-graph assertion, as the jobsRunner test does)
    - unknown message type → ignored, turn still completes
    - `appendMessages` with a stale lease token → 0 rows written, throws `HarnessCommitConflictError`
    - `defineAgent` with `fallbackModels` on this backend → throws `harness-claude-code-model`
    - the installed SDK's types expose `resume`, `tools`, `strictMcpConfig`, `canUseTool`, `includePartialMessages` and `abortController` options (type-level test), so later tasks rely on real options
  - Blast radius: API-backend agents → the existing agentLoop suite unchanged.
  - Skills: terreno-backend-api, claude-api

- [ ] **T2** — Auth modes, child environment and production guard
  - Depends on: T1
  - Files: ai/src/harness/claudeCode/auth.ts, ai/src/harness/claudeCode/auth.test.ts, ai/src/harness/claudeCode/backend.ts
  - Build: `buildClaudeCodeEnv({auth, baseEnv, configDir?})`. `apiKey` requires `ANTHROPIC_API_KEY` and passes it. `subscription` requires `CLAUDE_CODE_OAUTH_TOKEN` and deletes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`. `CLAUDE_CONFIG_DIR` is a per-conversation directory under `configRoot` (default `os.tmpdir()/terreno-claude-code`), deleted on `conversation.close()` or idle TTL; the env also sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_TELEMETRY=1`. A missing credential fails the turn with `harness-claude-code-auth` before any SDK call. `subscription` with `NODE_ENV=production` and no `allowSubscriptionInProduction: true` throws `harness-claude-code-subscription-production` from `claudeCode()` itself. Options never include `--bare`. Tokens never appear in logs or spans.
  - Seam: `buildClaudeCodeEnv` and `claudeCode()`.
  - Cases: subscription with both vars set → env has `CLAUDE_CODE_OAUTH_TOKEN` and no `ANTHROPIC_API_KEY`; apiKey without key → turn fails `harness-claude-code-auth`, fake `query` called 0 times; subscription in production → throws; with the flag → constructs; span and logger spies contain neither secret; two conversations → two different `CLAUDE_CONFIG_DIR`s; `close()` → that directory is deleted; env has `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_TELEMETRY=1`.
  - Skills: terreno-backend-api

- [ ] **T3** — Harness tools over in-process MCP, recorded per `tool_use` id
  - Depends on: T2
  - Files: ai/src/harness/claudeCode/mcpTools.ts, ai/src/harness/claudeCode/mcpTools.test.ts, ai/src/harness/claudeCode/backend.ts, ai/src/harness/defineAgent.ts, ai/src/harness/harness.ts, ai/src/harness/conversation.ts
  - Build: in-process MCP server named `harness` from the agent's resolved tools (zod → JSON Schema). A handler call runs the tool inline: `beforeTool` (a block → the block text is the result), wraps, `execute`, `afterTool`; TOOL span; memo `claudeCode.tool.<id>.started` before `execute` and `claudeCode.tool.<id>.result` after; commits the tool-call and tool-result messages. SDK options: `tools: []`, `strictMcpConfig: true`, `mcpServers: {harness}`, `permissionMode: "default"`, `canUseTool` → allow `mcp__harness__*`, deny anything else with message `"Tool not allowed for this agent"`. An approval-gated tool on a `claude-code` agent throws `harness-claude-code-approval-unsupported` wherever the tool set is resolved: `Harness.open` (registry resolved) and `createConversation({extensions})`.
  - Seam: a scripted turn that calls `mcp__harness__lookup`.
  - Cases: script calls the tool → `execute` ran once, `tool.started` / `tool.finished` events, tool-call + tool-result messages committed, TOOL span under the LLM span; `beforeTool` returns `{block: "no"}` → the SDK receives `"no"`; `execute` throws → error result to the SDK, turn continues; `canUseTool("Bash")` → deny with that message; options object equals the literal above; approval-gated tool in the agent's extensions → `Harness.open` throws; `createConversation({extensions: [approvalGate(…)]})` on a claude-code agent → throws; after the tool finishes, reading `claudeCode.tool.<id>.result` returns its result.
  - Skills: terreno-backend-api

- [ ] **T4** — Streaming deltas, steering, abort, `maxSteps` → `maxTurns`
  - Depends on: T3
  - Files: ai/src/harness/claudeCode/backend.ts, ai/src/harness/claudeCode/control.test.ts
  - Build: `includePartialMessages: true`; `stream_event` text deltas → coalesced `delta` events as on the API path. Steering input submitted mid-turn is written to the SDK's streaming input. Turn abort → the query's `AbortController`. Agent `maxSteps` → `maxTurns`; `result` subtype `error_max_turns` → `finishReason: "max-steps"`.
  - Cases: deltas "he", "llo" → `delta` events and a final message `"hello"`; steer mid-stream → the fake query received the extra user message; abort → query aborted, turn `aborted`; `error_max_turns` → result `max-steps`.
  - Skills: terreno-backend-api

- [ ] **T5** — Conversation session, resume, reseed and message idempotency
  - Depends on: T4
  - Files: ai/src/harness/claudeCode/session.ts, ai/src/harness/claudeCode/session.test.ts, ai/src/harness/claudeCode/backend.ts, ai/src/harness/models/harnessMessage.ts
  - Build: store `backendSession {kind: "claude-code", sessionId, startedAtSeq}` on the conversation from `system/init`. A turn with a session and no newer boundary passes `resume: sessionId` and only the new input. A replayed request phase (crash) also sets `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`. A boundary with `seq > startedAtSeq`, or the SDK reporting the session missing, starts a new session seeded with the rendered context history and sets `reseeded: true` on the span. `HarnessMessage.externalId` (SDK message `uuid`, unique partial `{conversationId, externalId}`) makes commits idempotent.
  - Cases: turn 2 after turn 1 → options carry `resume: "s1"` and the prompt is only turn 2's input; crash after 2 assistant messages committed → resumed stream re-sends them → the conversation still has 2 (by `externalId`); crash after a tool's result memo → re-asked tool returns the recorded result, `execute` not called again; reseed after an interrupted `never` tool → the seed contains that call with its interruption result and `execute` was called once in total; crash between `started` and `done` of a `never` tool → interruption error to the SDK; session missing → reseed prompt contains earlier user and assistant text, span `reseeded: true`; compaction boundary after turn 3 → turn 4 has no `resume` and its prompt starts with the summary; reset handoff → same with the note; a fork at seq 3 → the child has no `backendSession`, its first turn has no `resume`, and its prompt has no parent text after seq 3. Compaction for this backend: the backend supplies Phase 3's `summarize` seam as a one-shot `query()` with no tools and `maxTurns: 1`.
  - Skills: terreno-backend-api, mongoose-schema-safety, backend-test-env

- [ ] **T6** — Built-in Claude Code tools on the conversation's env, opt-in
  - Depends on: T5
  - Files: ai/src/harness/claudeCode/builtInTools.ts, ai/src/harness/claudeCode/builtInTools.test.ts, ai/src/harness/claudeCode/backend.ts
  - Build: `builtInTools` ⊆ `["Read", "Edit", "Write", "Bash", "Glob", "Grep"]` sets SDK `tools` to that list and `cwd` to the conversation env's root; only valid when the env is a `NodeExecutionEnv`, otherwise the turn fails with `harness-claude-code-env` ("built-in tools need a local NodeExecutionEnv; use codingTools() over MCP for a remote sandbox"). Built-in uses are committed as tool-call/result messages and TOOL spans, and recorded per `tool_use` id; `canUseTool` denies a recorded id (message `"Already run before the interruption"`).
  - Cases: allowlist `["Read"]` → options `tools: ["Read"]`, `cwd` = env root; remote env → `harness-claude-code-env`; scripted `Bash` use → messages and TOOL span; resumed turn re-issues the same `Bash` `tool_use` id → denied with that message, the command is not run.
  - Skills: terreno-backend-api

- [ ] **T7** — Live opt-in test, example operator agent, docs, changelog
  - Depends on: T6
  - Files: ai/src/harness/claudeCode/live.test.ts, example-backend/src/harness/claudeCodeAgent.ts, example-backend/src/harness/exampleHarness.ts, example-backend/src/adminScripts.ts, docs/reference/ai-harness.md, docs/explanation/durable-agent-harness.md, docs/how-to/run-agents-on-claude-code.md, changelog/unreleased/harness-claude-code-backend.md, docs/tasks/durable-agent-harness.md
  - Build: the live test runs only when `HARNESS_CLAUDE_CODE_LIVE=1` and a credential is set; otherwise it is skipped with that reason. It runs one turn that calls one harness tool. example-backend registers an operator agent `ops.assistant` on `claudeCode` when `HARNESS_CLAUDE_CODE_AUTH` is `subscription` or `apiKey`, started by the admin script `startOpsAssistant`; it is never wired to end-user chat. The how-to covers `claude setup-token`, env vars, the binary, the policy line and the production guard, and the multi-instance session caveat. Add Phase 6 to the parent task list.
  - Cases: live test as above (opt-in); the `docs-audit` skill reports no undocumented export.
  - Skills: update-docs, claude-api

## Assumptions

- The Agent SDK (`@anthropic-ai/claude-agent-sdk`) is the integration point; it bundles the
  `claude` binary and accepts `pathToClaudeCodeExecutable`. The version is pinned to a
  release more than two weeks old at build time. `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`,
  `tools: []` and `strictMcpConfig` are from Anthropic's docs; T1 verifies them against the
  installed SDK's types before T3–T5 rely on them.
- Claude Code's own internal auto-compaction stays on; harness boundaries govern the
  transcript the harness keeps.
- `total_cost_usd` is Anthropic's client-side estimate and is recorded as such; on a
  subscription it is informational only.

## Open questions (recommendation assumed)

| ID | Question | Recommendation | Why | If answered differently | Tasks affected |
| --- | --- | --- | --- | --- | --- |
| Q0 (fundamental) | Whose subscription logins: the operator's own, or an app's end users signing in with theirs? | The operator's own credential for agents the operator runs; refused in production unless `allowSubscriptionInProduction: true` | Anthropic's Agent SDK docs: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products"; a personal subscription is outside the org's BAA | End-user logins need Anthropic's written approval first, plus a per-user token store and login flow (a new phase) | T2, T7 |
| Q1 | May the Phase 4 `/gpt` chat facade use a `claudeCode` agent? | Only with `auth: apiKey`; the production guard (T2) already blocks subscription there | Same policy and PHI reasons as Q0 | Allow both; document only | T2 |
| Q2 | Support approval-gated tools on this backend? | Not in this phase; `defineAgent` rejects them | A live query cannot wait hours for an approval; parking would end Claude Code's loop after every tool | Add a park-and-resume path (end the query on an approval tool, resume the session after the decision) | T3 |
| Q3 | Build order for the remaining phases? | 3 → 4 → 5 → 6 | 6 needs 3 and 5; 4 needs none of them but edits `agentLoop.ts` too, so building phases one at a time avoids conflicts | 3 → 5 → 6 → 4 gets the Claude Code backend sooner and moves chat last | none |

## Expansions (follow up later)

| ID | Idea | Why it came up | Rough size | Depends on |
| --- | --- | --- | --- | --- |
| X1 | Codex / Gemini CLI backends | Same subscription motive | M each | T1 |
| X2 | Shared Claude Code session store across instances | Elephant | M | T5 |
| X3 | Approval-gated tools via park and resume | Q2 | M | T5 |

## Decisions

| ID | Question asked | Answer | What it changes |
| --- | --- | --- | --- |
| D1 | Support both direct API calls and the `claude` CLI for subscription logins | Yes, owner request (2026-12-02) | This IP |

## Sign-off

Status: draft
Cut: 2 rounds, 19 findings: 16 fixed, 3 moved to open questions (Q0 asked at sign-off; Q3), 0 rebutted
