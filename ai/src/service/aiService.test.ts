import {afterEach, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {trace} from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {APIError, logger} from "@terreno/api";
import {jsonSchema, type LanguageModel} from "ai";
import {assert} from "chai";
import mongoose from "mongoose";

import {AIRequest} from "../models/aiRequest";
import {MemoryTraceSink} from "../observability/local/traceStore";
import {ObservabilityApp, resetObservabilityApp} from "../observability/observabilityApp";
import type {ObservabilityPlugin, PromptVersionRef} from "../observability/types";
import {AIService, TemperaturePresets} from "./aiService";

const SENSITIVE_PLACEHOLDER = "[sensitive]";

// Create a mock LanguageModelV2
const createMockModel = (responseText = "Mock response") => {
  return {
    doGenerate: mock(async (_options: unknown) => ({
      content: [{text: responseText, type: "text" as const}],
      finishReason: "stop" as const,
      usage: {inputTokens: 5, outputTokens: 10},
    })),
    doStream: mock(async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({id: "t1", type: "text-start" as const});
          controller.enqueue({delta: "Mock ", id: "t1", type: "text-delta" as const});
          controller.enqueue({delta: "response", id: "t1", type: "text-delta" as const});
          controller.enqueue({id: "t1", type: "text-end" as const});
          controller.enqueue({
            finishReason: "stop" as const,
            type: "finish" as const,
            usage: {inputTokens: 5, outputTokens: 10},
          });
          controller.close();
        },
      }),
    })),
    modelId: "mock-model",
    provider: "mock-provider",
    specificationVersion: "v2" as const,
    supportedUrls: {},
  };
};

describe("AIService", () => {
  beforeEach(async () => {
    await AIRequest.deleteMany({});
  });

  afterEach(async () => {
    await AIRequest.deleteMany({});
    resetObservabilityApp();
  });

  describe("constructor", () => {
    it("should create an instance with default temperature", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});
      expect(service).toBeDefined();
    });

    it("should create an instance with custom temperature", () => {
      const model = createMockModel();
      const service = new AIService({
        defaultTemperature: TemperaturePresets.LOW,
        model: model as unknown as LanguageModel,
      });
      expect(service).toBeDefined();
    });
  });

  describe("generateText", () => {
    it("should generate text and log the request", async () => {
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const result = await service.generateText({
        prompt: "Say hello",
        userId,
      });

      expect(result).toBe("Hello world");

      // Verify request was logged
      const logs = await AIRequest.find({userId});
      expect(logs.length).toBe(1);
      expect(logs[0].prompt).toBe("Say hello");
      expect(logs[0].response).toBe("Hello world");
      expect(logs[0].aiModel).toBe("mock-model");
      expect(logs[0].requestType).toBe("general");
    });

    it("keeps a sensitive call's prompt and reply out of the request log and its telemetry", async () => {
      const model = createMockModel("Reply PHI-7");
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      await service.generateText({prompt: "Prompt PHI-7", sensitive: true, userId});

      const [log] = await AIRequest.find({userId}).lean();
      expect(log.prompt).toBe(SENSITIVE_PLACEHOLDER);
      expect(log.response).toBe(SENSITIVE_PLACEHOLDER);
      expect(log.metadata).toMatchObject({sensitive: true});
      expect(JSON.stringify(log)).not.toContain("PHI-7");
    });

    it("logs a caller's own sensitive record as written", async () => {
      const service = new AIService({model: createMockModel() as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();
      const observability = await service.resolveGenerateObservability({sensitive: true});

      await service.recordGenerate({
        observability,
        prompt: "Caller prompt",
        requestType: "general",
        response: "Caller reply",
        responseTime: 1,
        startTime: 0,
        userId,
      });

      const [log] = await AIRequest.find({userId}).lean();
      expect(log.prompt).toBe("Caller prompt");
      expect(log.response).toBe("Caller reply");
    });

    it("should log errors on failure", async () => {
      const model = createMockModel();
      model.doGenerate = mock(async () => {
        throw new Error("API error");
      });
      const service = new AIService({model: model as unknown as LanguageModel});

      await expect(service.generateText({prompt: "test"})).rejects.toThrow("API error");

      const logs = await AIRequest.find({});
      expect(logs.length).toBe(1);
      expect(logs[0].error).toBe("API error");
    });

    it("stores a sensitive call's failure as the placeholder with a ref its log line carries", async () => {
      const model = createMockModel();
      model.doGenerate = mock(async () => {
        throw new Error("Rejected input PHI-AISVC-2201");
      });
      const service = new AIService({model: model as unknown as LanguageModel});
      const errorLog = spyOn(logger, "error");
      try {
        await expect(
          service.generateText({prompt: "PHI-AISVC-2201", sensitive: true})
        ).rejects.toThrow();

        const [log] = await AIRequest.find({}).lean();
        expect(log.error).toBe("[sensitive] The model call failed");
        const errorRef = (log.metadata as {errorRef?: string}).errorRef;
        expect(typeof errorRef).toBe("string");
        expect(JSON.stringify(log)).not.toContain("PHI-AISVC-2201");
        expect(JSON.stringify(errorLog.mock.calls)).toContain(String(errorRef));
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain("PHI-AISVC-2201");
      } finally {
        errorLog.mockRestore();
      }
    });

    it("logs any failed structured call by ref, without its prompt, system, reply or error", async () => {
      const model = createMockModel("not json REPLY-JSON-7711");
      const service = new AIService({model: model as unknown as LanguageModel});
      const errorLog = spyOn(logger, "error");
      try {
        await expect(
          service.generateJsonValue({prompt: "PROMPT-JSON-7711", systemPrompt: "SYSTEM-JSON-7711"})
        ).rejects.toThrow();

        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).toContain("errorRef");
        for (const marker of ["PROMPT-JSON-7711", "SYSTEM-JSON-7711", "REPLY-JSON-7711"]) {
          expect(logged).not.toContain(marker);
        }
      } finally {
        errorLog.mockRestore();
      }
    });

    it("keeps a sensitive structured call's prompt and raw reply out of the log when it fails", async () => {
      const model = createMockModel("not json PHI-JSON-7710");
      const service = new AIService({model: model as unknown as LanguageModel});
      const errorLog = spyOn(logger, "error");
      try {
        await expect(
          service.generateJsonValue({
            prompt: "PHI-JSON-7710",
            sensitive: true,
            systemPrompt: "SYSTEM-MARK-7710",
          })
        ).rejects.toThrow();

        expect(JSON.stringify(errorLog.mock.calls)).not.toContain("PHI-JSON-7710");
        const [log] = await AIRequest.find({}).lean();
        expect(JSON.stringify(log)).not.toContain("PHI-JSON-7710");
        expect(JSON.stringify(log)).not.toContain("SYSTEM-MARK-7710");
      } finally {
        errorLog.mockRestore();
      }
    });
  });

  describe("generateJsonValue", () => {
    it("parses JSON, returns the value, and logs json_value", async () => {
      const model = createMockModel('{"ok":true,"n":3}');
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const result = await service.generateJsonValue({
        prompt: "Return a small object",
        userId,
      });

      expect(result).toEqual({n: 3, ok: true});

      const logs = await AIRequest.find({userId});
      expect(logs.length).toBe(1);
      expect(logs[0].requestType).toBe("json_value");
      expect(JSON.parse(logs[0].response ?? "{}")).toEqual({n: 3, ok: true});
    });

    it("parses JSON wrapped in markdown fences (including ```json:)", async () => {
      const model = createMockModel('```json:\n{"colon":true}\n```');
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateJsonValue({
        prompt: "Return JSON",
      });

      expect(result).toEqual({colon: true});
    });

    it("parses JSON wrapped in a generic ```lang fence", async () => {
      const model = createMockModel("```typescript\n[1,2]\n```");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateJsonValue({
        prompt: "Return JSON",
      });

      expect(result).toEqual([1, 2]);
    });

    it("logs errors when JSON output cannot be produced", async () => {
      const model = createMockModel("not-json");
      const service = new AIService({model: model as unknown as LanguageModel});

      await expect(service.generateJsonValue({prompt: "bad"})).rejects.toThrow();

      const logs = await AIRequest.find({prompt: "bad"});
      expect(logs.length).toBe(1);
      expect(logs[0].error).toBeTruthy();
      expect(logs[0].requestType).toBe("json_value");
      expect(logs[0].response).toBe("not-json");
      expect(logs[0].metadata?.rawModelTextCaptured).toBe(true);
    });
  });

  describe("generateJsonObject", () => {
    it("parses against a schema and logs json_object", async () => {
      const model = createMockModel('{"id":"item-1","count":2}');
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const schema = jsonSchema<{count: number; id: string}>({
        additionalProperties: false,
        properties: {
          count: {type: "number"},
          id: {type: "string"},
        },
        required: ["id", "count"],
        type: "object",
      });

      const result = await service.generateJsonObject({
        prompt: "Extract fields",
        schema,
        userId,
      });

      expect(result).toEqual({count: 2, id: "item-1"});

      const logs = await AIRequest.find({userId});
      expect(logs[0].requestType).toBe("json_object");
    });

    it("parses object output wrapped in markdown fences", async () => {
      const model = createMockModel('```json\n{"id":"fenced","count":9}\n```');
      const service = new AIService({model: model as unknown as LanguageModel});

      const schema = jsonSchema<{count: number; id: string}>({
        additionalProperties: false,
        properties: {
          count: {type: "number"},
          id: {type: "string"},
        },
        required: ["id", "count"],
        type: "object",
      });

      const result = await service.generateJsonObject({
        prompt: "Extract fields",
        schema,
      });

      expect(result).toEqual({count: 9, id: "fenced"});
    });

    it("parses object output that has a prose preamble and a trailing comma", async () => {
      const model = createMockModel(
        'Sure! Here is the object you asked for:\n{"id":"messy","count":4,}\nLet me know if you need more.'
      );
      const service = new AIService({model: model as unknown as LanguageModel});

      const schema = jsonSchema<{count: number; id: string}>({
        additionalProperties: false,
        properties: {
          count: {type: "number"},
          id: {type: "string"},
        },
        required: ["id", "count"],
        type: "object",
      });

      const result = await service.generateJsonObject({
        prompt: "Extract fields",
        schema,
      });

      assert.deepEqual(result, {count: 4, id: "messy"});
    });

    it("logs a sentinel response when the model returns no text content", async () => {
      const model = createMockModel();
      model.doGenerate = mock(async () => ({
        content: [],
        finishReason: "stop" as const,
        usage: {inputTokens: 5, outputTokens: 0},
      }));
      const service = new AIService({model: model as unknown as LanguageModel});
      const schema = jsonSchema<{id: string}>({
        properties: {id: {type: "string"}},
        required: ["id"],
        type: "object",
      });

      await expect(
        service.generateJsonObject({prompt: "no content", schema})
      ).rejects.toBeDefined();

      const logs = await AIRequest.find({prompt: "no content"});
      assert.lengthOf(logs, 1);
      assert.equal(logs[0].requestType, "json_object");
      assert.isOk(logs[0].error);
      assert.notEqual(logs[0].metadata?.rawModelTextCaptured, true);
    });
  });

  describe("generateJsonArray", () => {
    it("parses an array against an element schema and logs json_array", async () => {
      const model = createMockModel('{"elements":[10,20,30]}');
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const element = jsonSchema<number>({type: "number"});

      const result = await service.generateJsonArray({
        element,
        prompt: "List numbers",
        userId,
      });

      expect(result).toEqual([10, 20, 30]);

      const logs = await AIRequest.find({userId});
      expect(logs[0].requestType).toBe("json_array");
    });

    it("parses array payload when model wraps elements in markdown fences", async () => {
      const model = createMockModel('```json\n{"elements":[1,2]}\n```');
      const service = new AIService({model: model as unknown as LanguageModel});
      const element = jsonSchema<number>({type: "number"});

      const result = await service.generateJsonArray({
        element,
        prompt: "List numbers",
      });

      expect(result).toEqual([1, 2]);
    });

    it("logs the raw model text when the array payload cannot be parsed", async () => {
      const model = createMockModel("sorry, I cannot do that");
      const service = new AIService({model: model as unknown as LanguageModel});
      const element = jsonSchema<number>({type: "number"});

      await expect(service.generateJsonArray({element, prompt: "bad array"})).rejects.toBeDefined();

      const logs = await AIRequest.find({prompt: "bad array"});
      assert.lengthOf(logs, 1);
      assert.equal(logs[0].requestType, "json_array");
      assert.equal(logs[0].response, "sorry, I cannot do that");
      assert.isTrue(logs[0].metadata?.rawModelTextCaptured);
    });
  });

  describe("generateTextStream", () => {
    it("should stream text chunks", async () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const chunks: string[] = [];
      for await (const chunk of service.generateTextStream({prompt: "test"})) {
        chunks.push(chunk);
      }

      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.join("")).toBe("Mock response");
    });
  });

  describe("generateRemix", () => {
    it("should remix text", async () => {
      const model = createMockModel("Remixed text");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateRemix({text: "Original text"});
      expect(result).toBe("Remixed text");
    });
  });

  describe("generateSummary", () => {
    it("should summarize text", async () => {
      const model = createMockModel("Summary of the text");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateSummary({text: "Long text to summarize"});
      expect(result).toBe("Summary of the text");
    });
  });

  describe("translateText", () => {
    it("should translate text", async () => {
      const model = createMockModel("Hola mundo");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.translateText({
        targetLanguage: "Spanish",
        text: "Hello world",
      });
      expect(result).toBe("Hola mundo");
    });

    it("should translate text with explicit sourceLanguage", async () => {
      const model = createMockModel("Bonjour le monde");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.translateText({
        sourceLanguage: "English",
        targetLanguage: "French",
        text: "Hello world",
      });
      expect(result).toBe("Bonjour le monde");
    });
  });

  describe("modelId getter", () => {
    it("should return the model id from the underlying model", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      expect(service.modelId).toBe("mock-model");
    });

    it("should return 'unknown' when model has no modelId", () => {
      const model = {
        doGenerate: mock(async () => ({
          content: [],
          finishReason: "stop" as const,
          usage: {inputTokens: 0, outputTokens: 0},
        })),
        doStream: mock(async () => ({stream: new ReadableStream()})),
        provider: "mock-provider",
        specificationVersion: "v2" as const,
        supportedUrls: {},
      };
      const service = new AIService({model: model as unknown as LanguageModel});

      expect(service.modelId).toBe("unknown");
    });
  });

  describe("generateTextStream", () => {
    it("should log errors when the stream throws", async () => {
      const model = createMockModel();
      model.doStream = mock(async () => {
        throw new Error("Stream API error PROVIDER-TEXT-4471");
      });
      const service = new AIService({model: model as unknown as LanguageModel});
      const consoleError = spyOn(console, "error");

      const run = async () => {
        const chunks: string[] = [];
        for await (const chunk of service.generateTextStream({prompt: "stream test"})) {
          chunks.push(chunk);
        }
      };

      try {
        await expect(run()).rejects.toThrow();
        // The SDK's default onError would print the provider's text to the process log.
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }

      const logs = await AIRequest.find({prompt: "stream test"});
      expect(logs.length).toBe(1);
      expect(logs[0].error).toBeTruthy();
    });
  });

  describe("buildMessages logging", () => {
    it("logs no filename or URL for image and file parts", () => {
      const service = new AIService({model: createMockModel() as unknown as LanguageModel});
      const debug = spyOn(logger, "debug");
      try {
        service.buildMessages([
          {
            content: [
              {mimeType: "image/png", type: "image" as const, url: "https://x.test/PHI-IMG-1.png"},
              {
                filename: "PHI-NAME-2.pdf",
                mimeType: "application/pdf",
                type: "file" as const,
                url: "data:application/pdf;base64,PHIBYTES3",
              },
            ],
            text: "",
            type: "user",
          },
        ]);
        const logged = JSON.stringify(debug.mock.calls);
        for (const marker of ["PHI-IMG-1", "PHI-NAME-2", "PHIBYTES3"]) {
          expect(logged).not.toContain(marker);
        }
      } finally {
        debug.mockRestore();
      }
    });
  });

  describe("sensitive call telemetry", () => {
    it("exports no span, so no failure message or stack leaves", async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      trace.setGlobalTracerProvider(provider);
      try {
        const failing = createMockModel();
        failing.doGenerate = mock(async () => {
          throw new Error("Rejected PHI-OTEL-9");
        });
        const service = new AIService({model: failing as unknown as LanguageModel});
        await expect(service.generateText({prompt: "p", sensitive: true})).rejects.toThrow();
        expect(
          JSON.stringify(exporter.getFinishedSpans().map((s) => [s.events, s.status]))
        ).not.toContain("PHI-OTEL-9");
        expect(exporter.getFinishedSpans().length).toBe(0);

        await expect(service.generateText({prompt: "p"})).rejects.toThrow();
        expect(exporter.getFinishedSpans().length).toBeGreaterThan(0);
      } finally {
        trace.disable();
        await provider.shutdown();
      }
    });
  });

  describe("buildMessages file content", () => {
    it("should convert multi-modal user prompts with file content", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {
          content: [
            {text: "Please review this file", type: "text" as const},
            {
              filename: "report.pdf",
              mimeType: "application/pdf",
              type: "file" as const,
              url: "https://example.com/report.pdf",
            },
          ],
          text: "Please review this file",
          type: "user",
        },
      ]);

      expect(messages.length).toBe(1);
      const content = (
        messages[0] as {content: Array<{type: string; filename?: string; mediaType?: string}>}
      ).content;
      expect(content.length).toBe(2);
      expect(content[1].type).toBe("file");
      expect(content[1].filename).toBe("report.pdf");
      expect(content[1].mediaType).toBe("application/pdf");
    });
  });

  describe("generateChatStream", () => {
    it("should stream chat responses and log the request", async () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const chunks: string[] = [];
      for await (const chunk of service.generateChatStream({
        messages: [{content: "Hello", role: "user"}],
        userId,
      })) {
        chunks.push(chunk);
      }

      expect(chunks.join("")).toBe("Mock response");

      const logs = await AIRequest.find({userId});
      expect(logs.length).toBe(1);
      expect(logs[0].prompt).toContain("user: Hello");
      expect(logs[0].response).toBe("Mock response");
      expect(logs[0].aiModel).toBe("mock-model");
    });

    it("should log errors when chat stream fails", async () => {
      const model = createMockModel();
      model.doStream = mock(async () => {
        throw new Error("Chat stream failed");
      });
      const service = new AIService({model: model as unknown as LanguageModel});

      const run = async () => {
        const chunks: string[] = [];
        for await (const chunk of service.generateChatStream({
          messages: [{content: "Hi", role: "user"}],
        })) {
          chunks.push(chunk);
        }
      };

      await expect(run()).rejects.toThrow();

      const logs = await AIRequest.find({});
      const errLog = logs.find((log) => Boolean(log.error));
      expect(errLog).toBeDefined();
    });

    it("should accept systemPrompt override", async () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const chunks: string[] = [];
      for await (const chunk of service.generateChatStream({
        messages: [{content: "Hi", role: "user"}],
        systemPrompt: "You are a test assistant",
      })) {
        chunks.push(chunk);
      }

      expect(chunks.join("")).toBe("Mock response");
    });
  });

  describe("buildMessages", () => {
    it("should convert simple text prompts to CoreMessages", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {text: "Hello", type: "user"},
        {text: "Hi there!", type: "assistant"},
        {text: "How are you?", type: "user"},
      ]);

      expect(messages.length).toBe(3);
      expect(messages[0]).toEqual({content: "Hello", role: "user"});
      expect(messages[1]).toEqual({content: "Hi there!", role: "assistant"});
      expect(messages[2]).toEqual({content: "How are you?", role: "user"});
    });

    it("should give image-only assistant prompts stand-in text", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {text: "Make an image", type: "user"},
        {
          content: [
            {mimeType: "image/png", type: "image" as const, url: "data:image/png;base64,aGVsbG8="},
          ],
          text: "",
          type: "assistant",
        },
      ]);

      expect(messages[1]).toEqual({content: "[Generated image]", role: "assistant"});
    });

    it("skips streaming placeholders and empty failed replies", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {text: "First", type: "user"},
        {status: "error", text: "", type: "assistant"},
        {text: "Second", type: "user"},
        {status: "error", text: "Partial answer", type: "assistant"},
        {text: "Third", type: "user"},
        {status: "streaming", text: "Half", type: "assistant"},
      ]);

      expect(messages).toEqual([
        {content: "First", role: "user"},
        {content: "Second", role: "user"},
        {content: "Partial answer", role: "assistant"},
        {content: "Third", role: "user"},
      ]);
    });

    it("should convert multi-modal user prompts with image content", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {
          content: [
            {text: "What is this?", type: "text" as const},
            {mimeType: "image/jpeg", type: "image" as const, url: "https://example.com/img.jpg"},
          ],
          text: "What is this?",
          type: "user",
        },
      ]);

      expect(messages.length).toBe(1);
      expect(messages[0].role).toBe("user");
      const content = (messages[0] as {content: Array<{type: string; text?: string}>}).content;
      expect(content.length).toBe(2);
      expect(content[0].type).toBe("text");
      expect(content[0].text).toBe("What is this?");
      expect(content[1].type).toBe("image");
    });

    it("should skip tool-call and tool-result prompts", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {text: "What time is it?", type: "user"},
        {
          args: {},
          text: "Tool call: get_time",
          toolCallId: "c1",
          toolName: "get_time",
          type: "tool-call",
        },
        {
          result: "12:00",
          text: "Tool result: get_time",
          toolCallId: "c1",
          toolName: "get_time",
          type: "tool-result",
        },
        {text: "The time is 12:00", type: "assistant"},
      ]);

      expect(messages.length).toBe(2);
      expect(messages[0]).toEqual({content: "What time is it?", role: "user"});
      expect(messages[1]).toEqual({content: "The time is 12:00", role: "assistant"});
    });

    it("should handle system messages", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const messages = service.buildMessages([
        {text: "You are helpful", type: "system"},
        {text: "Hello", type: "user"},
      ]);

      expect(messages.length).toBe(2);
      expect(messages[0]).toEqual({content: "You are helpful", role: "system"});
    });

    describe("asks", () => {
      const planAsk = {
        options: [
          {id: "starter", label: "Starter"},
          {id: "team", label: "Team"},
        ],
        prompt: "Which plan should I set up?",
        select: "one",
      };
      const regionAsk = {
        options: [
          {id: "us", label: "US"},
          {id: "eu", label: "EU"},
        ],
        prompt: "Where should your data live?",
        select: "one",
      };
      const buildMessages = (prompts: Parameters<AIService["buildMessages"]>[0]) =>
        new AIService({model: createMockModel() as unknown as LanguageModel}).buildMessages(
          prompts
        );

      it("pairs each ask with its own answer when a later turn reuses the ask's id (D45)", () => {
        const askRow = (args: Record<string, unknown>) => ({
          args,
          ask: {kind: "choice" as const, status: "answered" as const},
          text: "Tool call: ask_choice",
          toolCallId: "call_reused",
          toolName: "ask_choice",
          type: "tool-call" as const,
        });
        const answerRow = (selected: string) => ({
          result: {action: "accept", content: {selected: [selected]}},
          text: "Tool result: ask_choice",
          toolCallId: "call_reused",
          toolName: "ask_choice",
          type: "tool-result" as const,
        });
        const messages = buildMessages([
          {text: "Set up my workspace", type: "user"},
          askRow(planAsk),
          answerRow("team"),
          {text: "Team it is.", type: "assistant"},
          {text: "Now the region", type: "user"},
          askRow(regionAsk),
          answerRow("eu"),
          {text: "EU it is.", type: "assistant"},
        ]);

        const results = messages
          .filter((message) => message.role === "tool")
          .map((message) => JSON.stringify(message.content));
        expect(results).toHaveLength(2);
        expect(results[0]).toContain("team");
        expect(results[1]).toContain("eu");
      });

      it("includes a completed ask as a tool call and its result, and still skips host tool rows", () => {
        const messages = buildMessages([
          {text: "Set up my workspace", type: "user"},
          {
            args: {},
            text: "Tool call: lookupPlans",
            toolCallId: "call_lookup",
            toolName: "lookupPlans",
            type: "tool-call",
          },
          {
            result: {plans: 2},
            text: "Tool result: lookupPlans",
            toolCallId: "call_lookup",
            toolName: "lookupPlans",
            type: "tool-result",
          },
          {
            args: planAsk,
            ask: {kind: "choice", status: "answered"},
            text: "Tool call: ask_choice",
            toolCallId: "call_plan",
            toolName: "ask_choice",
            type: "tool-call",
          },
          {
            result: {action: "accept", content: {selected: ["team"]}},
            text: "Tool result: ask_choice",
            toolCallId: "call_plan",
            toolName: "ask_choice",
            type: "tool-result",
          },
          {text: "Setting up the Team plan.", type: "assistant"},
          {text: "Thanks", type: "user"},
        ]);

        expect(messages).toEqual([
          {content: "Set up my workspace", role: "user"},
          {
            content: [
              {input: planAsk, toolCallId: "call_plan", toolName: "ask_choice", type: "tool-call"},
            ],
            role: "assistant",
          },
          {
            content: [
              {
                output: {type: "json", value: {action: "accept", content: {selected: ["team"]}}},
                toolCallId: "call_plan",
                toolName: "ask_choice",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
          {content: "Setting up the Team plan.", role: "assistant"},
          {content: "Thanks", role: "user"},
        ]);
      });

      it("puts consecutive ask calls from one step in one assistant message, in call order", () => {
        const messages = buildMessages([
          {text: "Set up my workspace", type: "user"},
          {
            args: planAsk,
            ask: {kind: "choice", status: "answered"},
            text: "Tool call: ask_choice",
            toolCallId: "call_plan",
            toolName: "ask_choice",
            type: "tool-call",
          },
          {
            args: regionAsk,
            ask: {kind: "choice", status: "cancelled"},
            text: "Tool call: ask_choice",
            toolCallId: "call_region",
            toolName: "ask_choice",
            type: "tool-call",
          },
          {
            result: {action: "cancel", reason: "one_ask_at_a_time"},
            text: "Tool result: ask_choice",
            toolCallId: "call_region",
            toolName: "ask_choice",
            type: "tool-result",
          },
          {
            result: {action: "decline"},
            text: "Tool result: ask_choice",
            toolCallId: "call_plan",
            toolName: "ask_choice",
            type: "tool-result",
          },
          {text: "No plan for now.", type: "assistant"},
        ]);

        expect(messages).toEqual([
          {content: "Set up my workspace", role: "user"},
          {
            content: [
              {input: planAsk, toolCallId: "call_plan", toolName: "ask_choice", type: "tool-call"},
              {
                input: regionAsk,
                toolCallId: "call_region",
                toolName: "ask_choice",
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
          {
            content: [
              {
                output: {type: "json", value: {action: "decline"}},
                toolCallId: "call_plan",
                toolName: "ask_choice",
                type: "tool-result",
              },
              {
                output: {type: "json", value: {action: "cancel", reason: "one_ask_at_a_time"}},
                toolCallId: "call_region",
                toolName: "ask_choice",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
          {content: "No plan for now.", role: "assistant"},
        ]);
      });

      it("skips an ask that is still waiting for an answer", () => {
        const messages = buildMessages([
          {text: "Set up my workspace", type: "user"},
          {
            args: planAsk,
            ask: {kind: "choice", status: "pending"},
            text: "Tool call: ask_choice",
            toolCallId: "call_plan",
            toolName: "ask_choice",
            type: "tool-call",
          },
        ]);

        expect(messages).toEqual([{content: "Set up my workspace", role: "user"}]);
      });

      it("skips approval asks, which are display-only", () => {
        const messages = buildMessages([
          {text: "Delete my completed todos", type: "user"},
          {
            args: {prompt: "Allow deleteCompletedTodos?"},
            ask: {kind: "confirm", origin: "approval", status: "answered"},
            text: "Tool call: deleteCompletedTodos",
            toolCallId: "approval_delete",
            toolName: "deleteCompletedTodos",
            type: "tool-call",
          },
          {
            result: {action: "accept", content: {confirmed: true}},
            text: "Tool result: deleteCompletedTodos",
            toolCallId: "approval_delete",
            toolName: "deleteCompletedTodos",
            type: "tool-result",
          },
          {text: "Deleted 2 todos.", type: "assistant"},
        ]);

        expect(messages).toEqual([
          {content: "Delete my completed todos", role: "user"},
          {content: "Deleted 2 todos.", role: "assistant"},
        ]);
      });

      it("skips ask rows without a tool call id or tool name, and sends null for a missing result", () => {
        const messages = buildMessages([
          {text: "Set up my workspace", type: "user"},
          {
            args: planAsk,
            ask: {kind: "choice", status: "answered"},
            text: "Tool call: ask_choice",
            type: "tool-call",
          },
          {
            args: planAsk,
            ask: {kind: "choice", status: "answered"},
            text: "Tool call: ask_choice",
            toolCallId: "call_nameless",
            type: "tool-call",
          },
          {
            result: {action: "decline"},
            text: "Tool result: ask_choice",
            toolCallId: "call_nameless",
            type: "tool-result",
          },
          {
            ask: {kind: "choice", status: "answered"},
            text: "Tool call: ask_choice",
            toolCallId: "call_bare",
            toolName: "ask_choice",
            type: "tool-call",
          },
          {
            text: "Tool result: ask_choice",
            toolCallId: "call_bare",
            toolName: "ask_choice",
            type: "tool-result",
          },
        ]);

        expect(messages).toEqual([
          {content: "Set up my workspace", role: "user"},
          {
            content: [
              {input: {}, toolCallId: "call_bare", toolName: "ask_choice", type: "tool-call"},
            ],
            role: "assistant",
          },
          {
            content: [
              {
                output: {type: "json", value: null},
                toolCallId: "call_bare",
                toolName: "ask_choice",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
        ]);
      });
    });
  });

  describe("generateChatStream", () => {
    it("streams chat responses and logs usage", async () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      const chunks: string[] = [];
      for await (const chunk of service.generateChatStream({
        messages: [{content: "Hi", role: "user"}],
        systemPrompt: "You are helpful",
        userId,
      })) {
        chunks.push(chunk);
      }
      expect(chunks.join("")).toBe("Mock response");

      const logs = await AIRequest.find({userId});
      expect(logs.length).toBe(1);
      expect(logs[0].response).toBe("Mock response");
    });

    it("logs errors from the stream", async () => {
      const model = createMockModel();
      model.doStream = mock(async () => {
        throw new Error("stream failure");
      });
      const service = new AIService({model: model as unknown as LanguageModel});
      const consoleError = spyOn(console, "error");
      let threw = false;
      try {
        for await (const _chunk of service.generateChatStream({
          messages: [{content: "Hi", role: "user"}],
        })) {
          // consume
        }
      } catch (err) {
        threw = true;
        expect(err).toBeDefined();
      }
      expect(threw).toBe(true);
      // The SDK's default onError would print the provider's text to the process log.
      expect(consoleError).not.toHaveBeenCalled();
      consoleError.mockRestore();

      const logs = await AIRequest.find({});
      const errored = logs.find((l) => !!l.error);
      expect(errored).toBeDefined();
    });
  });

  describe("buildMessages file parts", () => {
    it("includes file parts from multi-modal user prompts", () => {
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});
      const messages = service.buildMessages([
        {
          content: [
            {text: "Look", type: "text" as const},
            {
              filename: "doc.pdf",
              mimeType: "application/pdf",
              type: "file" as const,
              url: "https://example.com/doc.pdf",
            },
          ],
          text: "Look",
          type: "user",
        },
      ]);
      const content = (messages[0] as {content: Array<{type: string; filename?: string}>}).content;
      expect(content[1].type).toBe("file");
      expect(content[1].filename).toBe("doc.pdf");
    });
  });

  describe("observability traces and prompt resolve", () => {
    const PRODUCTION_BODY = "You are the production greeter.";
    const productionVersion: PromptVersionRef = {
      body: PRODUCTION_BODY,
      label: "production",
      name: "greeter",
      sensitive: true,
      version: 2,
    };

    const registerLocalApp = ({
      priceMap,
      promptVersion,
      traceSink,
    }: {
      priceMap?: {inputPerMTok: number; outputPerMTok: number};
      promptVersion?: PromptVersionRef;
      traceSink: MemoryTraceSink | {export: (trace: unknown) => Promise<void>};
    }): void => {
      const plugin: ObservabilityPlugin = {
        capabilities: new Set([
          "datasets",
          "experiments",
          "prompts",
          "reviewQueue",
          "scores",
          "traces",
        ]),
        datasetStore: {},
        experimentRunner: {},
        id: "local",
        promptRegistry: {
          get: async ({label, name}) => {
            if (!promptVersion) {
              return undefined;
            }
            if (name === promptVersion.name && (label ?? "production") === promptVersion.label) {
              return promptVersion;
            }
            return undefined;
          },
        },
        reviewQueue: {},
        traceSink: traceSink as MemoryTraceSink,
      };
      new ObservabilityApp({
        plugins: [plugin],
        priceMap: priceMap ? {"mock-model": priceMap} : undefined,
      });
    };

    it("exports a trace to every TraceSink", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});
      const userId = new mongoose.Types.ObjectId();

      await service.generateText({
        prompt: "Say hello",
        sessionId: "sess-1",
        userId,
      });

      expect(sink.traces.length).toBe(1);
      expect(sink.traces[0].userId).toBe(userId.toString());
      expect(sink.traces[0].sessionId).toBe("sess-1");
      expect(sink.traces[0].status).toBe("ok");
      expect(sink.traces[0].spans[0].kind).toBe("LLM");
      expect("costUsd" in (sink.traces[0].usage ?? {})).toBe(false);
    });

    it("exports a CHAIN root with TOOL children when childSpans are provided", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});
      const observability = await service.resolveGenerateObservability({});

      await service.recordGenerate({
        childSpans: [
          {
            durationMs: 5,
            endedAt: "2026-01-01T00:00:00.005Z",
            id: "tool-span",
            input: {q: "hello"},
            kind: "TOOL",
            name: "search",
            output: {results: ["item1"]},
            startedAt: "2026-01-01T00:00:00.000Z",
            status: "ok",
          },
        ],
        observability,
        prompt: "search",
        requestType: "general",
        response: "done",
        responseTime: 12,
        startTime: Date.parse("2026-01-01T00:00:00.000Z"),
      });

      assert.equal(sink.traces.length, 1);
      assert.equal(sink.traces[0].spans[0]?.kind, "CHAIN");
      assert.equal(sink.traces[0].spans.length, 2);
      const toolSpan = sink.traces[0].spans.find((span) => span.kind === "TOOL");
      assert.isDefined(toolSpan);
      assert.equal(toolSpan?.parentSpanId, sink.traces[0].spans[0]?.id);
      assert.deepEqual(toolSpan?.input, {q: "hello"});
      assert.deepEqual(toolSpan?.output, {results: ["item1"]});
    });

    it("does not export a trace when skipTrace is true", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({prompt: "Say hello", skipTrace: true});

      expect(sink.traces.length).toBe(0);
      const logs = await AIRequest.find({prompt: "Say hello"});
      expect(logs.length).toBe(1);
    });

    it("logs a throwing sink and still writes AIRequest", async () => {
      registerLocalApp({
        traceSink: {
          export: async () => {
            throw new Error("sink down");
          },
        },
      });
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateText({prompt: "Say hello"});

      expect(result).toBe("Hello world");
      const logs = await AIRequest.find({prompt: "Say hello"});
      expect(logs.length).toBe(1);
    });

    it("sets costUsd from the price map", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({
        priceMap: {inputPerMTok: 1000, outputPerMTok: 2000},
        traceSink: sink,
      });
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({prompt: "Say hello"});

      expect(sink.traces[0].usage?.costUsd).toBeCloseTo(0.025);
    });

    it("omits costUsd when the model is unpriced", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({prompt: "Say hello"});

      expect(sink.traces[0].usage?.costUsd).toBeUndefined();
    });

    it("resolves promptName before the model call even when skipTrace is true", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({promptVersion: productionVersion, traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({
        prompt: "User says hi",
        promptLabel: "production",
        promptName: "greeter",
        skipTrace: true,
      });

      expect(sink.traces.length).toBe(0);
      expect(model.doGenerate.mock.calls.length).toBe(1);
      const payload = JSON.stringify(model.doGenerate.mock.calls[0]);
      expect(payload).toContain(PRODUCTION_BODY);
    });

    it("returns 400 and does not call the model when the production label is missing", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({promptVersion: productionVersion, traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      try {
        await service.generateText({
          prompt: "User says hi",
          promptLabel: "production",
          promptName: "missing-prompt",
        });
        throw new Error("expected APIError");
      } catch (error) {
        expect(error).toBeInstanceOf(APIError);
        expect((error as APIError).status).toBe(400);
      }
      expect(model.doGenerate.mock.calls.length).toBe(0);
      expect(sink.traces.length).toBe(0);
    });

    it("returns 400 and does not call the model when no prompt registry is registered", async () => {
      resetObservabilityApp();
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      try {
        await service.generateText({
          prompt: "User says hi",
          promptName: "greeter",
        });
        throw new Error("expected APIError");
      } catch (error) {
        expect(error).toBeInstanceOf(APIError);
        expect((error as APIError).status).toBe(400);
      }
      expect(model.doGenerate.mock.calls.length).toBe(0);
    });

    it("inherits sensitive from the resolved prompt version", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({promptVersion: productionVersion, traceSink: sink});
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({
        prompt: "User says hi",
        promptName: "greeter",
      });

      expect(sink.traces[0].sensitive).toBe(true);
      expect(sink.traces[0].prompts).toEqual([{label: "production", name: "greeter", version: 2}]);
    });

    it("records a prompt's shared includes on the trace after the prompt itself", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({
        promptVersion: {
          ...productionVersion,
          includes: [{includedBy: "greeter", label: "production", name: "base-rules", version: 4}],
        },
        traceSink: sink,
      });
      const model = createMockModel("Hello world");
      const service = new AIService({model: model as unknown as LanguageModel});

      await service.generateText({prompt: "User says hi", promptName: "greeter"});

      expect(sink.traces[0].name).toBe("greeter");
      expect(sink.traces[0].prompts).toEqual([
        {label: "production", name: "greeter", version: 2},
        {includedBy: "greeter", label: "production", name: "base-rules", version: 4},
      ]);
    });

    it("still writes AIRequest for a chat stream when a sink is registered", async () => {
      const sink = new MemoryTraceSink();
      registerLocalApp({traceSink: sink});
      const model = createMockModel();
      const service = new AIService({model: model as unknown as LanguageModel});

      const chunks: string[] = [];
      for await (const chunk of service.generateChatStream({
        messages: [{content: "Hello", role: "user"}],
      })) {
        chunks.push(chunk);
      }

      expect(chunks.join("")).toBe("Mock response");
      const logs = await AIRequest.find({});
      expect(logs.length).toBe(1);
      expect(sink.traces.length).toBe(1);
    });
  });

  describe("generateBlocks", () => {
    const validDocument = '{"v":1,"blocks":[{"type":"heading","text":"Hello"}]}';
    const overLimitDocument =
      '{"v":1,"datasets":{"signups":{"source":"ref","id":"ds1","limit":5000}},"blocks":[{"type":"heading","text":"Hello"}]}';

    it("returns a validated document at deterministic temperature and logs ui_blocks", async () => {
      const model = createMockModel(validDocument);
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateBlocks({prompt: "Say hello"});

      expect(result.blocks[0]).toMatchObject({text: "Hello", type: "heading"});
      expect(model.doGenerate).toHaveBeenCalledTimes(1);
      const call = model.doGenerate.mock.calls[0]?.[0] as {temperature?: number} | undefined;
      expect(call?.temperature).toBe(0);
      expect(JSON.stringify(call)).toContain("Your entire reply is one document");
      const logs = await AIRequest.find({requestType: "ui_blocks"});
      expect(logs).toHaveLength(1);
      expect(logs[0].error).toBeUndefined();
    });

    it("repairs once and puts the error code in the second prompt", async () => {
      const model = createMockModel(overLimitDocument);
      let calls = 0;
      model.doGenerate = mock(async () => {
        calls += 1;
        const text = calls === 1 ? overLimitDocument : validDocument;
        return {
          content: [{text, type: "text" as const}],
          finishReason: "stop" as const,
          usage: {inputTokens: 5, outputTokens: 10},
        };
      });
      const service = new AIService({model: model as unknown as LanguageModel});

      const result = await service.generateBlocks({prompt: "Chart signups"});

      expect(result.blocks[0]).toMatchObject({text: "Hello", type: "heading"});
      expect(model.doGenerate).toHaveBeenCalledTimes(2);
      const second = JSON.stringify(model.doGenerate.mock.calls[1]?.[0]);
      expect(second).toContain("TOO_MANY_POINTS");
    });

    it("throws 502 when the model fails before a document exists", async () => {
      const model = createMockModel(validDocument);
      model.doGenerate = mock(async () => {
        throw new Error("model unavailable");
      });
      const service = new AIService({model: model as unknown as LanguageModel});

      await expect(service.generateBlocks({prompt: "Say hello"})).rejects.toMatchObject({
        status: 502,
        title: "Block generation failed",
      });
      expect(model.doGenerate).toHaveBeenCalledTimes(1);
    });

    it("throws 422 and logs error codes when the repair still fails", async () => {
      const model = createMockModel(overLimitDocument);
      const service = new AIService({model: model as unknown as LanguageModel});

      await expect(service.generateBlocks({prompt: "Still too big"})).rejects.toMatchObject({
        status: 422,
      });

      expect(model.doGenerate).toHaveBeenCalledTimes(2);
      const logs = await AIRequest.find({requestType: "ui_blocks"});
      expect(logs).toHaveLength(1);
      expect(logs[0].metadata?.errorCodes).toEqual(["TOO_MANY_POINTS"]);
    });
  });

  describe("TemperaturePresets", () => {
    it("should have correct values", () => {
      expect(TemperaturePresets.DETERMINISTIC).toBe(0);
      expect(TemperaturePresets.LOW).toBe(0.3);
      expect(TemperaturePresets.BALANCED).toBe(0.7);
      expect(TemperaturePresets.DEFAULT).toBe(1.0);
      expect(TemperaturePresets.HIGH).toBe(1.5);
      expect(TemperaturePresets.MAXIMUM).toBe(2.0);
    });
  });
});
