import {randomUUID} from "node:crypto";

import type {HarnessModelRef} from "@terreno/ai/harness";
import type {LanguageModel} from "ai";

/** The AI SDK's LanguageModelV2 object shape, derived from `ai` so no extra dependency is needed. */
type LanguageModelV2Like = Extract<LanguageModel, {specificationVersion: "v2"}>;
type DemoCallOptions = Parameters<LanguageModelV2Like["doGenerate"]>[0];
type DemoGenerateResult = Awaited<ReturnType<LanguageModelV2Like["doGenerate"]>>;
type DemoStreamResult = Awaited<ReturnType<LanguageModelV2Like["doStream"]>>;
type DemoStreamPart = DemoStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

/** Model reference of the deterministic chat model; LLM spans name it `demo/chat-demo`. */
export const CHAT_DEMO_MODEL: HarnessModelRef = {modelId: "chat-demo", provider: "demo"};

const CHAT_DEMO_HELLO = "Hello from the demo model.";
const CHAT_DEMO_TODO_REPLY = "Your todo stats are ready.";
const TODO_STATS_TOOL = "todoStats";
const ASK_CHOICE_TOOL = "ask_choice";
/** The pause between the chunks of a "slow" reply; six chunks take about 5 s. */
const SLOW_CHUNK_GAP_MS = 1000;
/** A "slow" reply streams these chunks one at a time, so a client can show it part-written. */
const SLOW_CHUNKS = ["Writing slowly:", " one,", " two,", " three,", " four,", " done."];
/** The whole text of a "slow" reply. */
export const CHAT_DEMO_SLOW_REPLY = SLOW_CHUNKS.join("");

const CHOICE_INPUT = {
  options: [
    {id: "starter", label: "Starter"},
    {id: "team", label: "Team"},
  ],
  prompt: "Which plan should I set up?",
  select: "one",
  title: "Choose a plan",
};

type DemoStep =
  | {kind: "slow"}
  | {kind: "text"; text: string}
  | {input: unknown; kind: "tool-call"; toolName: string};

const lastUserText = (options: DemoCallOptions): string => {
  const user = [...options.prompt].reverse().find((message) => message.role === "user");
  if (user?.role !== "user") {
    return "";
  }
  return user.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join(" ")
    .toLowerCase();
};

const offeredTools = (options: DemoCallOptions): Set<string> =>
  new Set((options.tools ?? []).map((tool) => tool.name));

/** Whether the latest user message is already followed by a tool result (the tool ran). */
const hasToolResultAfterUser = (options: DemoCallOptions): boolean => {
  const lastUser = options.prompt.map((message) => message.role).lastIndexOf("user");
  return options.prompt.slice(lastUser + 1).some((message) => message.role === "tool");
};

/** The `total` the todoStats tool returned for the latest user message, when it has one. */
const todoTotalOf = (options: DemoCallOptions): number | undefined => {
  const lastUser = options.prompt.map((message) => message.role).lastIndexOf("user");
  for (const message of options.prompt.slice(lastUser + 1)) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.content) {
      const output = (part as {output?: {type?: string; value?: unknown}}).output;
      const value = output?.type === "json" ? (output.value as {total?: unknown}) : undefined;
      if (typeof value?.total === "number") {
        return value.total;
      }
    }
  }
  return undefined;
};

const planStep = (options: DemoCallOptions): DemoStep => {
  const text = lastUserText(options);
  const tools = offeredTools(options);
  if (hasToolResultAfterUser(options)) {
    const total = todoTotalOf(options);
    if (text.includes("todos")) {
      // The count is the signed-in user's own, so a chat can show whose todos the tool read.
      return {
        kind: "text",
        text:
          total === undefined
            ? CHAT_DEMO_TODO_REPLY
            : `${CHAT_DEMO_TODO_REPLY} You have ${total} todos.`,
      };
    }
    return {kind: "text", text: CHAT_DEMO_HELLO};
  }
  if (text.includes("slow")) {
    return {kind: "slow"};
  }
  if (text.includes("todos") && tools.has(TODO_STATS_TOOL)) {
    return {input: {}, kind: "tool-call", toolName: TODO_STATS_TOOL};
  }
  if (text.includes("choose") && tools.has(ASK_CHOICE_TOOL)) {
    return {input: CHOICE_INPUT, kind: "tool-call", toolName: ASK_CHOICE_TOOL};
  }
  return {kind: "text", text: CHAT_DEMO_HELLO};
};

const usageFor = (
  options: DemoCallOptions,
  text: string
): {inputTokens: number; outputTokens: number; totalTokens: number} => {
  const inputTokens = Math.ceil(JSON.stringify(options.prompt).length / 4);
  const outputTokens = Math.max(1, Math.ceil(text.length / 4));
  return {inputTokens, outputTokens, totalTokens: inputTokens + outputTokens};
};

const wait = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Demo model request aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Demo model request aborted"));
      },
      {once: true}
    );
  });
};

const generate = async (options: DemoCallOptions): Promise<DemoGenerateResult> => {
  const step = planStep(options);
  if (step.kind === "tool-call") {
    return {
      content: [
        {
          input: JSON.stringify(step.input),
          toolCallId: `demo-${step.toolName}-${randomUUID()}`,
          toolName: step.toolName,
          type: "tool-call",
        },
      ],
      finishReason: "tool-calls",
      usage: usageFor(options, CHAT_DEMO_HELLO),
      warnings: [],
    };
  }
  const text = step.kind === "text" ? step.text : CHAT_DEMO_HELLO;
  return {
    content: [{text, type: "text"}],
    finishReason: "stop",
    usage: usageFor(options, text),
    warnings: [],
  };
};

const stream = async (options: DemoCallOptions): Promise<DemoStreamResult> => {
  const step = planStep(options);
  const usage = usageFor(options, CHAT_DEMO_HELLO);
  if (step.kind === "tool-call") {
    return {
      stream: new ReadableStream<DemoStreamPart>({
        start(controller) {
          controller.enqueue({type: "stream-start", warnings: []});
          controller.enqueue({
            input: JSON.stringify(step.input),
            toolCallId: `demo-${step.toolName}-${randomUUID()}`,
            toolName: step.toolName,
            type: "tool-call",
          });
          controller.enqueue({finishReason: "tool-calls", type: "finish", usage});
          controller.close();
        },
      }),
    };
  }
  const chunks = step.kind === "slow" ? SLOW_CHUNKS : [step.text];
  return {
    stream: new ReadableStream<DemoStreamPart>({
      async start(controller) {
        controller.enqueue({type: "stream-start", warnings: []});
        controller.enqueue({id: "demo-text", type: "text-start"});
        for (const [index, delta] of chunks.entries()) {
          if (index > 0) {
            try {
              await wait(SLOW_CHUNK_GAP_MS, options.abortSignal);
            } catch (error: unknown) {
              controller.error(error);
              return;
            }
          }
          controller.enqueue({delta, id: "demo-text", type: "text-delta"});
        }
        controller.enqueue({id: "demo-text", type: "text-end"});
        controller.enqueue({finishReason: "stop", type: "finish", usage});
        controller.close();
      },
    }),
  };
};

/**
 * A deterministic, local chat `LanguageModel` for dev and e2e runs (`CHAT_DEMO_MODEL=true`).
 * By prompt: "slow" streams `CHAT_DEMO_SLOW_REPLY` in six chunks about 1 s apart (until aborted); "todos" calls the
 * `todoStats` tool when offered, then answers; "choose" asks a choice question when `ask_choice`
 * is offered; anything else gets a fixed hello. Never calls a network.
 */
export const createChatDemoModel = (): LanguageModel => {
  const model: LanguageModelV2Like = {
    doGenerate: generate,
    doStream: stream,
    modelId: CHAT_DEMO_MODEL.modelId,
    provider: CHAT_DEMO_MODEL.provider,
    specificationVersion: "v2",
    supportedUrls: {},
  };
  return model;
};
