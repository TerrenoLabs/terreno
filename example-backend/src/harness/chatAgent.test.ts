import {afterEach, describe, expect, it} from "bun:test";
import {GPT_CHAT_AGENT_NAME} from "@terreno/ai";

import {CHAT_DEMO_MODEL} from "../ai/chatDemoModel";
import {chatAgentModel, createChatAgent} from "./chatAgent";
import {CLINIC_SERVER_MODEL, resolveExampleModel} from "./clinicModels";

const original = process.env.CHAT_DEMO_MODEL;

afterEach(() => {
  if (original === undefined) {
    delete process.env.CHAT_DEMO_MODEL;
  } else {
    process.env.CHAT_DEMO_MODEL = original;
  }
});

describe("chat agent", () => {
  it("uses the deterministic chat model with CHAT_DEMO_MODEL=true", () => {
    process.env.CHAT_DEMO_MODEL = "true";
    expect(chatAgentModel()).toEqual(CHAT_DEMO_MODEL);
    const agent = createChatAgent();
    expect(agent.name).toBe(GPT_CHAT_AGENT_NAME);
    expect(agent.model).toEqual(CHAT_DEMO_MODEL);
  });

  it("starts on the Gemini model otherwise", () => {
    delete process.env.CHAT_DEMO_MODEL;
    expect(chatAgentModel()).toEqual(CLINIC_SERVER_MODEL);
  });

  it("resolves the chat demo model for a conversation", () => {
    const model = resolveExampleModel(CHAT_DEMO_MODEL, {conversationId: "c1"});
    expect(typeof model === "object" && model.modelId).toBe("chat-demo");
  });

  it("falls back to the scripted demo agent for a chat with no credentials", () => {
    const saved = {key: process.env.GEMINI_API_KEY, project: process.env.GOOGLE_VERTEX_PROJECT};
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_VERTEX_PROJECT;
    try {
      const model = resolveExampleModel(CLINIC_SERVER_MODEL, {conversationId: "c-none"});
      expect(typeof model === "object" && model.modelId).toBe("terreno-demo-agent");
    } finally {
      if (saved.key) {
        process.env.GEMINI_API_KEY = saved.key;
      }
      if (saved.project) {
        process.env.GOOGLE_VERTEX_PROJECT = saved.project;
      }
    }
  });
});
