# Durable text chat, first server slice

Status: In review in [PR #1824](https://github.com/TerrenoLabs/terreno/pull/1824)

This slice of [Phase 4](../implementationPlans/durable-agent-harness-durable-chat.md)
addresses text chat recovery for server-configured agents. The existing engine remains
the default. The [configuration guide](../reference/ai.md#durable-text-chat) describes
the supported inputs and how to retry.

## Decisions

- Use one transaction for creating a conversation and its history. The owner,
  projection name and first request id identify a retry that lost its history id.
- Commit the user row with the turn claim and finalize the placeholder when the
  harness releases the conversation. Every worker registers the same projection.
- Treat streamed text as provisional. A new attempt can replace it. The persisted
  answer is authoritative on reconnect.
- Keep prompt text and provider error messages out of route error responses and
  diagnostic logs. Expose fixed messages for failure cases.

## Verification

Run `cd ai && bun test ./src/routes/durableChat.test.ts` with a MongoDB replica set.
Check recovery after lease loss, duplicate first submissions, competing turns,
cross-account access, cursor replay and error handling.

## Remaining Phase 4 work

The client integration, queueing and interruption controls, asks and approvals,
attachments, caller-supplied keys and migration of existing chats are separate work.
