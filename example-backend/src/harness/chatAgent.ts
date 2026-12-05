import {GPT_CHAT_AGENT_NAME} from "@terreno/ai";
import {defineAgent, type HarnessModelRef} from "@terreno/ai/harness";

import {CHAT_DEMO_MODEL} from "../ai/chatDemoModel";
import {CLINIC_SERVER_MODEL} from "./clinicModels";

/**
 * The model a new chat starts on: the deterministic chat model when `CHAT_DEMO_MODEL=true`,
 * otherwise the Gemini model, which the resolver swaps for the scripted demo agent when the
 * server has no credentials and the chat sent no key.
 */
export const chatAgentModel = (): HarnessModelRef =>
  process.env.CHAT_DEMO_MODEL === "true" ? CHAT_DEMO_MODEL : CLINIC_SERVER_MODEL;

/** The `terreno.gpt.chat` agent that `/gpt/prompt` runs on the harness. */
export const createChatAgent = (): ReturnType<typeof defineAgent> => {
  const model = chatAgentModel();
  return defineAgent({
    context: {compactionModel: model},
    instructions: "You are a helpful assistant in the Terreno example app.",
    maxSteps: 5,
    model,
    name: GPT_CHAT_AGENT_NAME,
  });
};
