import type {HarnessModelRef, HarnessModelResolver} from "@terreno/ai/harness";
import {APIError} from "@terreno/api";
import type {LanguageModel} from "ai";

import {CHAT_DEMO_MODEL, createChatDemoModel} from "../ai/chatDemoModel";
import {createModelFromKey, createServerModel} from "../api/ai";
import {createDemoAgentModel} from "../api/demoAgent";
import {getChatCredentials} from "./chatCredentials";
import {CLINIC_DEMO_MODEL, createClinicDemoModel} from "./clinicDemoModel";

/** The configured-provider model the summarizer uses when Gemini or Vertex credentials exist. */
export const CLINIC_SERVER_MODEL: HarnessModelRef = {
  modelId: "gemini-2.5-flash",
  provider: "google",
};

/** Tried after the server model's retryable failures run out. */
export const CLINIC_SERVER_FALLBACK_MODEL: HarnessModelRef = {
  modelId: "gemini-2.5-flash-lite",
  provider: "google",
};

/**
 * The summarizer's model: the deterministic demo model when `CLINIC_DEMO_MODEL=true` or when
 * no provider is configured (no `GOOGLE_VERTEX_PROJECT` and no `GEMINI_API_KEY`), otherwise
 * `CLINIC_SERVER_MODEL`. Decided once when the harness opens; each conversation keeps the
 * model it started with.
 */
export const clinicSummarizerModels = (): {
  fallbackModels: HarnessModelRef[];
  model: HarnessModelRef;
} => {
  if (process.env.CLINIC_DEMO_MODEL === "true" || !createServerModel()) {
    return {fallbackModels: [], model: CLINIC_DEMO_MODEL};
  }
  return {fallbackModels: [CLINIC_SERVER_FALLBACK_MODEL], model: CLINIC_SERVER_MODEL};
};

/**
 * `Harness.open({models})` for the example: `demo/*` refs get the local demo model, `google/*`
 * refs the configured Gemini / Vertex model. Anything else (or Google without credentials)
 * throws, which fails the turn with `Model ... could not be resolved`.
 */
export const resolveExampleModel: HarnessModelResolver = (ref, context): LanguageModel => {
  // A chat request that names its own model id (the chat screen sends one) on the demo
  // provider still gets the deterministic chat model; only the summarizer id gets its own.
  if (ref.provider === CHAT_DEMO_MODEL.provider && ref.modelId !== CLINIC_DEMO_MODEL.modelId) {
    return createChatDemoModel();
  }
  if (ref.provider === CLINIC_DEMO_MODEL.provider) {
    return createClinicDemoModel();
  }
  if (ref.provider === CLINIC_SERVER_MODEL.provider) {
    // A key the chat screen pasted for this conversation wins; it lives in this process only.
    const heldKey = context ? getChatCredentials().get(context.conversationId) : undefined;
    if (heldKey) {
      return createModelFromKey(heldKey, ref.modelId);
    }
    // A chat that was started with a key never falls back to server credentials or the demo
    // agent: a runner that does not hold the key fails the turn so the client sends it again.
    if (context?.requiresApiKey) {
      throw new APIError({
        code: "per-request-api-key-missing",
        detail: "This chat was started with an API key that this server instance no longer holds",
        status: 400,
        title: "Send the API key again",
      });
    }
    const model = createServerModel(ref.modelId);
    if (model) {
      return model;
    }
    // Chat without any credentials answers with the scripted demo agent.
    if (context) {
      return createDemoAgentModel() as unknown as LanguageModel;
    }
    throw new APIError({
      code: "clinic-model-credentials-missing",
      detail: `${ref.provider}/${ref.modelId} needs GEMINI_API_KEY or GOOGLE_VERTEX_PROJECT on the server`,
      status: 500,
      title: "Model credentials are missing",
    });
  }
  throw new APIError({
    code: "clinic-model-provider-unknown",
    detail: `The example backend has no model provider named "${ref.provider}"`,
    status: 500,
    title: "Unknown model provider",
  });
};
