import {APIError} from "@terreno/api";

import type {ObservabilityGenerateClient, ObservabilityRequestAiServiceFactory} from "../types";

const MISSING_AI_SERVICE_TITLE =
  "No AI service is available. Configure ObservabilityApp.aiService or provide an AI API key.";

export interface ResolveRequestAiServiceOptions {
  aiService?: ObservabilityGenerateClient;
  /** The request's headers, lower-cased, as `ctx.headers` gives them. */
  headers: Record<string, string>;
  modelId?: string;
  requestAiServiceFactory?: ObservabilityRequestAiServiceFactory;
}

/**
 * Prefer the server-wide client, then let the host build one from the caller's
 * `x-ai-api-key` header so admins can run AI routes with their own provider key.
 */
export const resolveRequestAiService = ({
  aiService,
  headers,
  modelId,
  requestAiServiceFactory,
}: ResolveRequestAiServiceOptions): ObservabilityGenerateClient => {
  const resolved =
    aiService ??
    requestAiServiceFactory?.({
      apiKey: headers["x-ai-api-key"],
      modelId,
    });
  if (!resolved) {
    throw new APIError({status: 503, title: MISSING_AI_SERVICE_TITLE});
  }
  return resolved;
};
