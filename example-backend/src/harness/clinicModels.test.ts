import {describe, expect, it} from "bun:test";

import {CLINIC_DEMO_MODEL} from "./clinicDemoModel";
import {
  CLINIC_SERVER_FALLBACK_MODEL,
  CLINIC_SERVER_MODEL,
  clinicSummarizerModels,
  resolveExampleModel,
} from "./clinicModels";

const modelLabel = (model: ReturnType<typeof resolveExampleModel>): string =>
  typeof model === "string" ? model : `${model.provider}/${model.modelId}`;

describe("clinic summarizer models", () => {
  it("uses the configured Gemini model when GEMINI_API_KEY is set", () => {
    process.env.GEMINI_API_KEY = "test-api-key";
    expect(clinicSummarizerModels()).toEqual({
      fallbackModels: [CLINIC_SERVER_FALLBACK_MODEL],
      model: CLINIC_SERVER_MODEL,
    });
  });

  it("falls back to the demo model without provider credentials", () => {
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    expect(clinicSummarizerModels()).toEqual({fallbackModels: [], model: CLINIC_DEMO_MODEL});
  });

  it("forces the demo model with CLINIC_DEMO_MODEL=true", () => {
    process.env.GEMINI_API_KEY = "test-api-key";
    process.env.CLINIC_DEMO_MODEL = "true";
    expect(clinicSummarizerModels().model).toEqual(CLINIC_DEMO_MODEL);
  });

  it("resolves demo and google refs and refuses anything else", () => {
    expect(modelLabel(resolveExampleModel(CLINIC_DEMO_MODEL))).toBe("demo/clinic-summarizer-demo");
    process.env.GEMINI_API_KEY = "test-api-key";
    expect(modelLabel(resolveExampleModel(CLINIC_SERVER_MODEL))).toContain("gemini-2.5-flash");
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    expect(() => resolveExampleModel(CLINIC_SERVER_MODEL)).toThrow(
      expect.objectContaining({
        code: "clinic-model-credentials-missing",
        detail:
          "google/gemini-2.5-flash needs GEMINI_API_KEY or GOOGLE_VERTEX_PROJECT on the server",
        message: "Model credentials are missing",
        status: 500,
      })
    );
    expect(() => resolveExampleModel({modelId: "x", provider: "openai"})).toThrow(
      expect.objectContaining({
        code: "clinic-model-provider-unknown",
        detail: 'The example backend has no model provider named "openai"',
        message: "Unknown model provider",
        status: 500,
      })
    );
  });

  it("gives a chat request that names its own model on the demo provider the chat model", () => {
    expect(modelLabel(resolveExampleModel({modelId: "gemini-3.8-flash", provider: "demo"}))).toBe(
      "demo/chat-demo"
    );
  });

  it("fails a chat started with a per-request key when this process does not hold it", () => {
    process.env.GEMINI_API_KEY = "server-key";
    let thrown: unknown;
    try {
      resolveExampleModel(CLINIC_SERVER_MODEL, {conversationId: "c1", requiresApiKey: true});
    } catch (error) {
      thrown = error;
    }
    expect((thrown as {code?: string}).code).toBe("per-request-api-key-missing");
    // Without the flag, the server model still answers.
    expect(resolveExampleModel(CLINIC_SERVER_MODEL, {conversationId: "c1"})).toBeDefined();
  });

  it("builds the model from the turn's own key", () => {
    Reflect.deleteProperty(process.env, "GEMINI_API_KEY");
    const model = resolveExampleModel(CLINIC_SERVER_MODEL, {
      apiKey: "caller-key",
      conversationId: "c1",
      requiresApiKey: true,
    });
    expect(modelLabel(model)).toContain("gemini-2.5-flash");
  });
});
