import type {HarnessAgentContextOptions, HarnessMessageDocument} from "../types/harness";
import type {HarnessModels} from "./commit";

const CHARS_PER_TOKEN = 4;

export const DEFAULT_RESERVE_TOKENS = 16_384;
export const DEFAULT_BACKGROUND_TOKENS = 32_768;

/**
 * Tokens the next request will use: the input the last request reported plus a chars/4
 * estimate of everything added since. Without a reported figure it is all estimate.
 */
export const estimateContextTokens = ({
  lastInputTokens,
  texts,
}: {
  lastInputTokens?: number;
  texts: string[];
}): number => {
  const chars = texts.reduce((sum, text) => sum + text.length, 0);
  return (lastInputTokens ?? 0) + Math.ceil(chars / CHARS_PER_TOKEN);
};

/** Estimates at or above `backgroundAt` start a compaction; at or above `blockingAt`, wait for one. */
export const contextThresholds = (
  context: HarnessAgentContextOptions | undefined
): {backgroundAt: number; blockingAt: number} | undefined => {
  if (!context || context.contextWindow === undefined) {
    return undefined;
  }
  const blockingAt = context.contextWindow - (context.reserveTokens ?? DEFAULT_RESERVE_TOKENS);
  return {
    backgroundAt: blockingAt - (context.backgroundTokens ?? DEFAULT_BACKGROUND_TOKENS),
    blockingAt,
  };
};

const messageText = (message: Pick<HarnessMessageDocument, "parts">): string =>
  message.parts.map((part) => (part.type === "text" ? part.text : JSON.stringify(part))).join("");

/**
 * Estimate the tokens of the next request from the stored history. Uses the last LLM
 * span's `inputTokens` from the newest assistant message still in the history; a boundary
 * placed after that request makes the figure stale, so everything is estimated by size.
 */
export const estimateHistoryTokens = async ({
  boundary,
  history,
  models,
}: {
  boundary?: HarnessMessageDocument;
  history: ReadonlyArray<HarnessMessageDocument>;
  models: HarnessModels;
}): Promise<number> => {
  const lastAssistantIndex = history.findLastIndex(
    (message) => message.role === "assistant" && message.turnTaskId
  );
  const allTexts = [...(boundary ? [boundary] : []), ...history].map(messageText);
  const lastAssistant = history[lastAssistantIndex];
  if (!lastAssistant?.turnTaskId) {
    return estimateContextTokens({texts: allTexts});
  }
  const turn = await models.task.findOne({_id: lastAssistant.turnTaskId}, {traceId: 1});
  const span = turn
    ? await models.span
        .findOne({kind: "LLM", traceId: turn.traceId, "usage.inputTokens": {$exists: true}})
        .sort({_id: -1})
    : null;
  const lastInputTokens = span?.usage?.inputTokens;
  if (typeof lastInputTokens !== "number") {
    return estimateContextTokens({texts: allTexts});
  }
  return estimateContextTokens({
    lastInputTokens,
    texts: history.slice(lastAssistantIndex).map(messageText),
  });
};
