import type {APIError} from "@terreno/api";
import {chatError, publicDetail} from "./safeLog";

/**
 * The fence between the two chat engines (D47). Every legacy-engine write to a `GptHistory`
 * filters with `onLegacyEngine`, so once a migration links the chat to a durable conversation,
 * a legacy turn still running (on this version or an older one) changes nothing more: no row
 * reaches the history that the durable transcript does not have. The migration also stops the
 * reply such a turn is streaming, which fences writers that predate this filter.
 */
export const onLegacyEngine = <T extends object>(filter: T): T & {conversationId: null} => ({
  ...filter,
  conversationId: null,
});

/** The 409 for a legacy-engine request on a chat the durable engine owns. */
export const durableEngineError = (): APIError =>
  chatError({
    detail: publicDetail(
      "This chat runs on the durable engine; the legacy engine cannot answer it."
    ),
    status: 409,
    title: "history-on-durable-engine",
  });
