import {describe, expect, it} from "bun:test";
import {generateText, streamText, tool} from "ai";
import {z} from "zod";

import {CHAT_DEMO_MODEL, CHAT_DEMO_SLOW_REPLY, createChatDemoModel} from "./chatDemoModel";

const todoStats = tool({
  description: "Count todos",
  execute: async (): Promise<{open: number}> => ({open: 2}),
  inputSchema: z.object({}),
});

describe("chat demo model", () => {
  it("names itself demo/chat-demo", () => {
    const model = createChatDemoModel();
    expect(CHAT_DEMO_MODEL).toEqual({modelId: "chat-demo", provider: "demo"});
    expect(typeof model === "object" && `${model.provider}/${model.modelId}`).toBe(
      "demo/chat-demo"
    );
  });

  it("answers a plain prompt with the same scripted text every time, without a network", async () => {
    const first = await generateText({model: createChatDemoModel(), prompt: "Hello"});
    const second = await generateText({model: createChatDemoModel(), prompt: "Hello"});
    expect(first.text).toBe("Hello from the demo model.");
    expect(second.text).toBe(first.text);
    expect(first.usage.outputTokens).toBeGreaterThan(0);
  });

  it("streams the scripted text", async () => {
    const streamed = streamText({model: createChatDemoModel(), prompt: "Hello"});
    expect(await streamed.text).toBe("Hello from the demo model.");
  });

  it("calls the todoStats tool when asked about todos, then answers from its result", async () => {
    const result = await generateText({
      model: createChatDemoModel(),
      prompt: "How many todos do I have?",
      stopWhen: ({steps}) => steps.length >= 3,
      tools: {todoStats},
    });
    expect(result.steps[0].toolCalls.map((call) => call.toolName)).toEqual(["todoStats"]);
    expect(result.steps[0].toolResults).toHaveLength(1);
    expect(result.text).toBe("Your todo stats are ready.");
  });

  it("does not call a tool for a todo prompt when the tool is not offered", async () => {
    const result = await generateText({
      model: createChatDemoModel(),
      prompt: "How many todos do I have?",
    });
    expect(result.steps[0].toolCalls).toEqual([]);
  });

  it("streams a slow reply as visible text in several chunks over seconds", async () => {
    const started = Date.now();
    const streamed = streamText({model: createChatDemoModel(), prompt: "Write something slow"});
    const chunks: string[] = [];
    for await (const delta of streamed.textStream) {
      chunks.push(delta);
    }
    expect(chunks.length).toBeGreaterThanOrEqual(5);
    expect(chunks.join("")).toBe(CHAT_DEMO_SLOW_REPLY);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4000);
  }, 10_000);

  it("holds a slow reply open after its first words until aborted", async () => {
    const controller = new AbortController();
    const streamed = streamText({
      abortSignal: controller.signal,
      model: createChatDemoModel(),
      onError: () => undefined,
      prompt: "Write something slow",
    });
    let text = "";
    const reader = streamed.textStream[Symbol.asyncIterator]();
    const first = await reader.next();
    text += first.value ?? "";
    expect(text.length).toBeGreaterThan(0);
    const next = reader.next().catch(() => ({done: true, value: undefined}));
    const settled = await Promise.race([
      next.then(() => "ended"),
      new Promise<string>((resolve) => setTimeout(() => resolve("held"), 300)),
    ]);
    expect(settled).toBe("held");
    controller.abort();
    await next;
  });
  describe("choice ask", () => {
    const askChoice = tool({
      description: "Ask a choice",
      inputSchema: z.object({
        options: z.array(z.object({id: z.string(), label: z.string()})),
        prompt: z.string(),
        select: z.string(),
        title: z.string(),
      }),
    });

    it("calls ask_choice with the plan options when asked to choose (generate)", async () => {
      const result = await generateText({
        model: createChatDemoModel(),
        prompt: "Please choose a plan",
        tools: {ask_choice: askChoice},
      });
      const call = result.steps[0].toolCalls[0];
      expect(call.toolName).toBe("ask_choice");
      expect(call.input).toMatchObject({
        options: [
          {id: "starter", label: "Starter"},
          {id: "team", label: "Team"},
        ],
        select: "one",
        title: "Choose a plan",
      });
    });

    it("streams the ask_choice tool call and finishes with tool-calls", async () => {
      const streamed = streamText({
        model: createChatDemoModel(),
        prompt: "Please choose a plan",
        tools: {ask_choice: askChoice},
      });
      const calls = await streamed.toolCalls;
      expect(calls.map((call) => call.toolName)).toEqual(["ask_choice"]);
      expect(await streamed.finishReason).toBe("tool-calls");
    });

    it("does not ask when ask_choice is not offered", async () => {
      const result = await generateText({model: createChatDemoModel(), prompt: "choose"});
      expect(result.steps[0].toolCalls).toEqual([]);
      expect(result.text).toBe("Hello from the demo model.");
    });
  });

  it("streams a todoStats tool call and answers after its result", async () => {
    const streamed = streamText({
      model: createChatDemoModel(),
      prompt: "How many todos do I have?",
      stopWhen: ({steps}) => steps.length >= 3,
      tools: {todoStats},
    });
    expect(await streamed.text).toBe("Your todo stats are ready.");
    const steps = await streamed.steps;
    expect(steps[0].toolCalls.map((call) => call.toolName)).toEqual(["todoStats"]);
  });

  it("answers hello when the prompt has no user message", async () => {
    const model = createChatDemoModel();
    if (typeof model === "string") {
      throw new Error("expected a model object");
    }
    const result = await model.doGenerate({prompt: [{content: "system only", role: "system"}]});
    expect(result.content).toEqual([{text: "Hello from the demo model.", type: "text"}]);
  });

  it("errors the slow stream when the signal is already aborted", async () => {
    const model = createChatDemoModel();
    if (typeof model === "string") {
      throw new Error("expected a model object");
    }
    const controller = new AbortController();
    controller.abort();
    const {stream} = await model.doStream({
      abortSignal: controller.signal,
      prompt: [{content: [{text: "go slow", type: "text"}], role: "user"}],
    });
    const reader = stream.getReader();
    let failure: unknown;
    try {
      for (;;) {
        const {done} = await reader.read();
        if (done) {
          break;
        }
      }
    } catch (error: unknown) {
      failure = error;
    }
    expect((failure as Error).message).toBe("Demo model request aborted");
  });
  it("includes the todo total the tool returned in its answer", async () => {
    const countingTool = tool({
      execute: async () => ({datasetId: null, rowCount: 0, total: 2}),
      inputSchema: z.object({}),
    });
    const result = await generateText({
      model: createChatDemoModel(),
      prompt: "How many todos do I have?",
      stopWhen: ({steps}) => steps.length >= 3,
      tools: {todoStats: countingTool},
    });
    expect(result.text).toBe("Your todo stats are ready. You have 2 todos.");
  });
});
