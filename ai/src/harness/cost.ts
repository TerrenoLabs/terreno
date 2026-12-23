import type {ModelPrice} from "../observability/types";

/** Price of one model call from its token usage; undefined when the model is not priced. */
export const costUsd = ({
  inputTokens,
  modelId,
  outputTokens,
  priceMap,
}: {
  inputTokens?: number;
  modelId: string;
  outputTokens?: number;
  priceMap?: Record<string, ModelPrice>;
}): number | undefined => {
  const price = priceMap?.[modelId];
  if (!price || inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }
  return (price.inputPerMTok * inputTokens + price.outputPerMTok * outputTokens) / 1_000_000;
};
