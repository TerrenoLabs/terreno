import {randomUUID} from "node:crypto";
import {APIError, logger} from "@terreno/api";
import {type BlocksDocument, blocksJsonSchema, validateBlocks} from "@terreno/blocks";
import type {
  DataContent,
  JSONValue,
  LanguageModel,
  ModelMessage,
  ToolCallPart,
  ToolResultPart,
} from "ai";
import {
  generateText as aiGenerateText,
  jsonSchema,
  NoObjectGeneratedError,
  Output,
  stepCountIs,
  streamText,
} from "ai";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import {redactModelFailure, streamErrorReadByCaller} from "../harness/modelCall";
import {pairToolParts} from "../harness/toolModelOutput";
import {AIRequest} from "../models/aiRequest";
import {getObservabilityApp} from "../observability/observabilityAppRegistry";
import type {ModelPrice, PromptVersionRef, SpanRecord, TraceRecord} from "../observability/types";
import type {
  AIRequestType,
  AIServiceOptions,
  GenerateChatStreamOptions,
  GenerateJsonArrayOptions,
  GenerateJsonObjectOptions,
  GenerateJsonValueOptions,
  GenerateObservabilityOptions,
  GenerateStreamOptions,
  GenerateTextOptions,
  GptHistoryPrompt,
  RemixOptions,
  SummaryOptions,
  TranslateOptions,
} from "../types";
import {withStrippedJsonFencesModel} from "./jsonFenceModel";
import {
  CONTENT_SUMMARY_PROMPT,
  DEFAULT_GPT_MEMORY,
  JSON_VALUE_SYSTEM_PROMPT,
  REMIX_PROMPT,
  TERRENO_UI_BLOCKS_SYSTEM_PROMPT,
  TRANSLATION_PROMPT,
} from "./prompts";
import {logFailureRef} from "./safeLog";

export const TemperaturePresets = {
  BALANCED: 0.7,
  DEFAULT: 1.0,
  DETERMINISTIC: 0,
  HIGH: 1.5,
  LOW: 0.3,
  MAXIMUM: 2.0,
} as const;

/**
 * True for the call row of an ask the model made. Approval asks are display-only: the model did
 * not call a tool by that name with those arguments, so they are not replayed.
 */
const isModelAskCall = (prompt: GptHistoryPrompt): boolean =>
  prompt.type === "tool-call" && prompt.ask !== undefined && prompt.ask.origin !== "approval";

/**
 * The result row of each of the model's ask calls, by call row. A result answers its own call by
 * order and turn (`pairToolParts`), never by id alone: a provider can reuse an ask's id (D45).
 */
const collectAskResults = (
  prompts: GptHistoryPrompt[]
): Map<GptHistoryPrompt, GptHistoryPrompt> => {
  const pairs = pairToolParts(
    prompts.flatMap((prompt) =>
      (prompt.type === "tool-call" || prompt.type === "tool-result") && prompt.toolCallId
        ? [
            {
              kind: prompt.type === "tool-call" ? ("call" as const) : ("result" as const),
              ref: prompt,
              toolCallId: prompt.toolCallId,
              ...(prompt.streamId ? {turnTaskId: prompt.streamId} : {}),
            },
          ]
        : []
    )
  );
  const results = new Map<GptHistoryPrompt, GptHistoryPrompt>();
  for (const [result, call] of pairs) {
    if (isModelAskCall(call)) {
      results.set(call, result);
    }
  }
  return results;
};

const getModelId = (model: LanguageModel): string => {
  if (typeof model === "string") {
    return model;
  }
  return (model as {modelId?: string}).modelId ?? "unknown";
};

const toIsoUtc = (millis: number): string => {
  return DateTime.fromMillis(millis, {zone: "utc"}).toISO() ?? "";
};

const readTokenUsage = (
  usage:
    | {
        completionTokens?: number;
        inputTokens?: number;
        outputTokens?: number;
        promptTokens?: number;
        totalTokens?: number;
      }
    | undefined
): {inputTokens?: number; outputTokens?: number; totalTokens?: number} => {
  return {
    inputTokens: usage?.inputTokens ?? usage?.promptTokens,
    outputTokens: usage?.outputTokens ?? usage?.completionTokens,
    totalTokens: usage?.totalTokens,
  };
};

const computeCostUsd = (params: {
  inputTokens?: number;
  modelId: string;
  outputTokens?: number;
  priceMap?: Record<string, ModelPrice>;
}): number | undefined => {
  if (!params.priceMap) {
    return undefined;
  }
  const price = params.priceMap[params.modelId];
  if (!price || params.inputTokens === undefined || params.outputTokens === undefined) {
    return undefined;
  }
  return (
    (price.inputPerMTok * params.inputTokens + price.outputPerMTok * params.outputTokens) /
    1_000_000
  );
};

interface ResolvedObservability {
  priceMap?: Record<string, ModelPrice>;
  promptRef?: PromptVersionRef;
  sensitive: boolean;
  sessionId?: string;
  skipTrace: boolean;
  systemPrompt?: string;
  traceId?: string;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{24}$/i;

/**
 * The AI SDK telemetry settings for one call. A sensitive call's spans carry no inputs or
 * outputs, so an OpenTelemetry exporter never receives the content either.
 */
const telemetryOf = (
  functionId: string,
  observability: {sensitive?: boolean}
): {functionId: string; isEnabled: true; recordInputs?: false; recordOutputs?: false} => ({
  functionId,
  isEnabled: true,
  ...(observability.sensitive ? {recordInputs: false, recordOutputs: false} : {}),
});

/** What the request log stores in place of a sensitive call's prompt and response. */
const SENSITIVE_PLACEHOLDER = "[sensitive]";

/** Mints an id a caller can pass as `traceId` before a generate call and return to its client. */
export const createTraceId = (): string => {
  return new mongoose.Types.ObjectId().toHexString();
};

const CONTENT_FREE_METADATA_KEYS = new Set(["finishReason", "rawModelTextCaptured"]);

export class AIService {
  readonly model: LanguageModel;
  readonly defaultTemperature: number;
  private structuredJsonModel?: LanguageModel;

  constructor({model, defaultTemperature = TemperaturePresets.DEFAULT}: AIServiceOptions) {
    this.model = model;
    this.defaultTemperature = defaultTemperature;
  }

  get modelId(): string {
    return getModelId(this.model);
  }

  private getModelForStructuredJson(): LanguageModel {
    if (!this.structuredJsonModel) {
      this.structuredJsonModel = withStrippedJsonFencesModel(this.model);
    }
    return this.structuredJsonModel;
  }

  private describeStructuredGenerationError(error: unknown): string {
    if (error instanceof Error) {
      const base = `${error.name}: ${error.message}`;
      if (error.cause instanceof Error) {
        return `${base} | cause: ${error.cause.name}: ${error.cause.message}`;
      }
      return base;
    }
    return String(error);
  }

  private extractRawModelTextFromStructuredError(error: unknown): string | undefined {
    if (NoObjectGeneratedError.isInstance(error) && typeof error.text === "string") {
      return error.text;
    }
    if (error instanceof Error && "text" in error) {
      const t = (error as {text?: unknown}).text;
      if (typeof t === "string") {
        return t;
      }
    }
    return undefined;
  }

  private extractFinishReasonFromStructuredError(error: unknown): string | undefined {
    if (NoObjectGeneratedError.isInstance(error) && error.finishReason) {
      return error.finishReason;
    }
    return undefined;
  }

  private async logStructuredJsonFailure(params: {
    error: unknown;
    observability: ResolvedObservability;
    prompt: string;
    requestType: AIRequestType;
    responseTime: number;
    startTime: number;
    system: string;
    userId?: mongoose.Types.ObjectId;
  }): Promise<void> {
    const rawText = this.extractRawModelTextFromStructuredError(params.error);
    const responseForLog =
      rawText !== undefined && rawText.length > 0
        ? rawText
        : "(no raw model text captured on this error)";
    const errorDescription = this.describeStructuredGenerationError(params.error);
    const finishReason = this.extractFinishReasonFromStructuredError(params.error);
    const errorStack =
      params.error instanceof Error && typeof params.error.stack === "string"
        ? params.error.stack.length > 8000
          ? `${params.error.stack.slice(0, 8000)}…`
          : params.error.stack
        : undefined;

    // The process log never carries the prompt, system, raw reply or provider error (D63): it
    // names the failure by ref, and the request log row (access-controlled) keeps the detail.
    // A sensitive call's request log row carries the placeholder and its own ref.
    const errorRef = params.observability.sensitive
      ? undefined
      : logFailureRef({
          context: {aiModel: getModelId(this.model), finishReason, requestType: params.requestType},
          error: params.error,
          message: "AIService structured JSON generation failed",
        });

    await this.logRequestAndTrace({
      error: errorDescription,
      metadata: {
        ...(errorRef ? {errorRef} : {}),
        errorStack,
        finishReason,
        rawModelTextCaptured: Boolean(rawText && rawText.length > 0),
        system: params.system,
      },
      observability: params.observability,
      prompt: params.prompt,
      requestType: params.requestType,
      response: responseForLog,
      responseTime: params.responseTime,
      startTime: params.startTime,
      userId: params.userId,
    });
  }

  private async logRequest(params: {
    aiModel: string;
    error?: string;
    metadata?: Record<string, unknown>;
    prompt: string;
    requestType: AIRequestType;
    response?: string;
    responseTime?: number;
    tokensUsed?: number;
    userId?: mongoose.Types.ObjectId;
  }): Promise<void> {
    try {
      await AIRequest.logRequest(params);
    } catch {
      // Logging failures should not break the main flow
    }
  }

  private async resolveObservability(
    options: GenerateObservabilityOptions & {systemPrompt?: string}
  ): Promise<ResolvedObservability> {
    if (options.traceId !== undefined && !TRACE_ID_PATTERN.test(options.traceId)) {
      throw new APIError({status: 400, title: "traceId must be an object id"});
    }
    let promptRef: PromptVersionRef | undefined;
    let systemPrompt = options.systemPrompt;
    let sensitive = options.sensitive ?? false;

    if (options.promptName) {
      const registry = getObservabilityApp()?.promptRegistry;
      if (!registry) {
        throw new APIError({status: 400, title: "Prompt registry is not configured"});
      }
      const label = options.promptLabel ?? "production";
      const version = await registry.get({label, name: options.promptName});
      if (!version) {
        throw new APIError({
          status: 400,
          title: `Unknown prompt "${options.promptName}" with label "${label}"`,
        });
      }
      promptRef = version;
      systemPrompt = version.body;
      if (options.sensitive === undefined) {
        sensitive = Boolean(version.sensitive);
      }
    }

    return {
      priceMap: options.priceMap,
      promptRef,
      sensitive,
      sessionId: options.sessionId,
      skipTrace: options.skipTrace === true,
      systemPrompt,
      traceId: options.traceId,
    };
  }

  private observabilityFields(options: GenerateObservabilityOptions): GenerateObservabilityOptions {
    return {
      priceMap: options.priceMap,
      promptLabel: options.promptLabel,
      promptName: options.promptName,
      sensitive: options.sensitive,
      sessionId: options.sessionId,
      skipTrace: options.skipTrace,
      traceId: options.traceId,
    };
  }

  private buildTraceRecord(params: {
    error?: string;
    childSpans?: SpanRecord[];
    inputTokens?: number;
    metadata?: Record<string, unknown>;
    observability: ResolvedObservability;
    outputTokens?: number;
    prompt: string;
    requestType: AIRequestType;
    response?: string;
    responseTime: number;
    startTime: number;
    userId?: mongoose.Types.ObjectId;
  }): TraceRecord {
    const modelId = getModelId(this.model);
    const priceMap = params.observability.priceMap;
    const app = getObservabilityApp();
    const effectivePriceMap = priceMap ?? app?.priceMap;
    const costUsd = computeCostUsd({
      inputTokens: params.inputTokens,
      modelId,
      outputTokens: params.outputTokens,
      priceMap: effectivePriceMap,
    });
    const usage = {
      inputTokens: params.inputTokens,
      model: modelId,
      outputTokens: params.outputTokens,
      ...(costUsd === undefined ? {} : {costUsd}),
    };
    const status = params.error ? "error" : "ok";
    const startedAt = toIsoUtc(params.startTime);
    const endedAt = toIsoUtc(params.startTime + params.responseTime);
    const spanName = params.observability.promptRef?.name ?? params.requestType;
    const childSpans = params.childSpans ?? [];
    let spans: SpanRecord[];

    if (childSpans.length > 0) {
      const rootId = randomUUID();
      const rootSpan: SpanRecord = {
        durationMs: params.responseTime,
        endedAt,
        id: rootId,
        input: params.prompt,
        kind: "CHAIN",
        name: spanName,
        output: params.response,
        startedAt,
        status,
        usage,
        ...(params.error ? {error: params.error} : {}),
      };
      spans = [
        rootSpan,
        ...childSpans.map((child) => {
          return {
            ...child,
            parentSpanId: child.parentSpanId ?? rootId,
          };
        }),
      ];
    } else {
      spans = [
        {
          durationMs: params.responseTime,
          endedAt,
          id: randomUUID(),
          input: params.prompt,
          kind: "LLM",
          name: spanName,
          output: params.response,
          startedAt,
          status,
          usage,
          ...(params.error ? {error: params.error} : {}),
        },
      ];
    }

    const promptRef = params.observability.promptRef;
    return {
      endedAt,
      id: params.observability.traceId ?? randomUUID(),
      input: params.prompt,
      name: spanName,
      output: params.response,
      prompts: promptRef
        ? [
            {label: promptRef.label, name: promptRef.name, version: promptRef.version},
            ...(promptRef.includes ?? []),
          ]
        : [],
      sensitive: params.observability.sensitive,
      sessionId: params.observability.sessionId,
      spans,
      startedAt,
      status,
      usage,
      userId: params.userId?.toString(),
      ...(params.error ? {errorSummary: params.error} : {}),
    };
  }

  private async logRequestAndTrace(params: {
    error?: string;
    /** True for a caller's own record (`recordGenerate`), which is logged as written. */
    isCallerRecord?: boolean;
    childSpans?: SpanRecord[];
    inputTokens?: number;
    metadata?: Record<string, unknown>;
    observability: ResolvedObservability;
    outputTokens?: number;
    prompt: string;
    requestType: AIRequestType;
    response?: string;
    responseTime: number;
    startTime: number;
    tokensUsed?: number;
    userId?: mongoose.Types.ObjectId;
  }): Promise<void> {
    // A sensitive call this service made keeps its content out of the request log; the trace
    // marks it sensitive instead. A caller's own record (`recordGenerate`) stays as written.
    const isRedacted = params.observability.sensitive && params.isCallerRecord !== true;
    const redacted =
      isRedacted && params.error !== undefined
        ? redactModelFailure({
            cause: undefined,
            context: {aiModel: getModelId(this.model), requestType: params.requestType},
            label: "AIService",
          })
        : undefined;
    const error = redacted ? redacted.error : params.error;
    // An error stack starts with the error's message, so it goes with the message.
    // A sensitive row keeps only content-free metadata: the system prompt and raw text stay out.
    const metadataWithoutStack = Object.fromEntries(
      Object.entries(params.metadata ?? {}).filter(([key]) => CONTENT_FREE_METADATA_KEYS.has(key))
    );
    await this.logRequest({
      aiModel: getModelId(this.model),
      error,
      metadata: {
        ...(isRedacted ? metadataWithoutStack : params.metadata),
        ...(params.inputTokens === undefined ? {} : {inputTokens: params.inputTokens}),
        ...(params.outputTokens === undefined ? {} : {outputTokens: params.outputTokens}),
        ...(isRedacted ? {sensitive: true} : {}),
        ...(redacted ? {errorRef: redacted.errorRef} : {}),
      },
      prompt: isRedacted ? SENSITIVE_PLACEHOLDER : params.prompt,
      requestType: params.requestType,
      response:
        isRedacted && params.response !== undefined ? SENSITIVE_PLACEHOLDER : params.response,
      responseTime: params.responseTime,
      tokensUsed: params.tokensUsed,
      userId: params.userId,
    });

    const app = getObservabilityApp();
    if (!app || params.observability.skipTrace) {
      return;
    }

    const trace = this.buildTraceRecord({
      childSpans: params.childSpans,
      error,
      inputTokens: params.inputTokens,
      observability: params.observability,
      outputTokens: params.outputTokens,
      prompt: params.prompt,
      requestType: params.requestType,
      response: params.response,
      responseTime: params.responseTime,
      startTime: params.startTime,
      userId: params.userId,
    });

    const results = await Promise.allSettled(
      app.traceSinks.map((sink) => {
        return sink.export(trace);
      })
    );
    for (const result of results) {
      if (result.status === "rejected") {
        logFailureRef({error: result.reason, message: "Observability TraceSink.export failed"});
      }
    }
  }

  async resolveGenerateObservability(
    options: GenerateObservabilityOptions & {systemPrompt?: string}
  ): Promise<ResolvedObservability> {
    return this.resolveObservability(options);
  }

  async recordGenerate(params: {
    childSpans?: SpanRecord[];
    error?: string;
    inputTokens?: number;
    metadata?: Record<string, unknown>;
    observability: ResolvedObservability;
    outputTokens?: number;
    prompt: string;
    requestType: AIRequestType;
    response?: string;
    responseTime: number;
    startTime: number;
    tokensUsed?: number;
    userId?: mongoose.Types.ObjectId;
  }): Promise<void> {
    await this.logRequestAndTrace({...params, isCallerRecord: true});
  }

  async generateText(options: GenerateTextOptions): Promise<string> {
    const observability = await this.resolveObservability(options);
    const {prompt, temperature, maxOutputTokens, userId} = options;
    const startTime = DateTime.now().toMillis();

    try {
      const result = await aiGenerateText({
        experimental_telemetry: telemetryOf("generate-text", observability),
        maxOutputTokens,
        model: this.model,
        prompt,
        system: observability.systemPrompt,
        temperature: temperature ?? this.defaultTemperature,
      });

      const responseTime = DateTime.now().toMillis() - startTime;
      const tokens = readTokenUsage(result.usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt,
        requestType: "general",
        response: result.text,
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });

      return result.text;
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logRequestAndTrace({
        error: error instanceof Error ? error.message : String(error),
        observability,
        prompt,
        requestType: "general",
        responseTime,
        startTime,
        userId,
      });
      throw error;
    }
  }

  /**
   * One block document. Uses deterministic temperature. A failed check is repaired once unless
   * `repair` is false. A second failure throws 422 and logs `metadata.errorCodes`.
   */
  async generateBlocks(options: {
    prompt: string;
    repair?: boolean;
    systemPrompt?: string;
    userId?: mongoose.Types.ObjectId;
  }): Promise<BlocksDocument> {
    const {prompt, repair = true, systemPrompt, userId} = options;
    const system = systemPrompt ?? TERRENO_UI_BLOCKS_SYSTEM_PROMPT;
    const startTime = DateTime.now().toMillis();

    const requestDocument = async (
      userPrompt: string
    ): Promise<{document?: BlocksDocument; error?: string}> => {
      try {
        const result = await aiGenerateText({
          experimental_telemetry: {functionId: "generate-blocks", isEnabled: true},
          model: this.getModelForStructuredJson(),
          output: Output.object({
            schema: jsonSchema<BlocksDocument>(blocksJsonSchema as never),
          }),
          prompt: userPrompt,
          system,
          temperature: TemperaturePresets.DETERMINISTIC,
        });
        return {document: result.output};
      } catch (error) {
        return {error: error instanceof Error ? error.message : String(error)};
      }
    };

    const finish = async ({
      error,
      errorCodes,
      response,
    }: {
      error?: string;
      errorCodes?: string[];
      response?: string;
    }): Promise<void> => {
      await this.logRequest({
        aiModel: getModelId(this.model),
        error,
        metadata: errorCodes ? {errorCodes} : undefined,
        prompt,
        requestType: "ui_blocks",
        response,
        responseTime: DateTime.now().toMillis() - startTime,
        userId,
      });
    };

    const first = await requestDocument(prompt);
    if (!first.document) {
      await finish({error: first.error ?? "Block generation failed"});
      throw new APIError({status: 502, title: "Block generation failed"});
    }
    const firstCheck = validateBlocks(first.document);
    if (first.document && firstCheck?.ok) {
      await finish({response: JSON.stringify(first.document)});
      return first.document;
    }

    const firstCodes =
      firstCheck && !firstCheck.ok ? firstCheck.errors.map((error) => error.code) : [];
    const firstDetail =
      firstCheck && !firstCheck.ok
        ? firstCheck.errors
            .map((error) => `${error.path} ${error.code} ${error.message}`)
            .join("\n")
        : first.error;
    if (!repair) {
      await finish({
        error: firstDetail ?? "Block document failed validation",
        errorCodes: firstCodes,
      });
      throw new APIError({
        meta: {fields: Object.fromEntries(firstCodes.map((code) => [code, code]))},
        status: 422,
        title: "Block document failed validation",
      });
    }

    const second = await requestDocument(
      `${prompt}\n\nErrors:\n${firstDetail ?? "invalid document"}`
    );
    if (!second.document) {
      await finish({error: second.error ?? "Block generation failed"});
      throw new APIError({status: 502, title: "Block generation failed"});
    }
    const secondCheck = validateBlocks(second.document);
    if (second.document && secondCheck?.ok) {
      await finish({response: JSON.stringify(second.document)});
      return second.document;
    }
    const errorCodes =
      secondCheck && !secondCheck.ok ? secondCheck.errors.map((error) => error.code) : firstCodes;
    await finish({
      error: "Block document failed validation",
      errorCodes,
    });
    throw new APIError({
      meta: {
        fields: Object.fromEntries(
          (errorCodes.length > 0 ? errorCodes : ["invalid"]).map((code) => [code, code])
        ),
      },
      status: 422,
      title: "Block document failed validation",
    });
  }

  /** Any JSON value (object, array, primitive, or null) via the AI SDK `Output.json()` parser. */
  async generateJsonValue(options: GenerateJsonValueOptions): Promise<JSONValue> {
    const observability = await this.resolveObservability({
      ...options,
      systemPrompt: options.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT,
    });
    const {maxOutputTokens, outputDescription, outputName, prompt, temperature, userId} = options;
    const startTime = DateTime.now().toMillis();
    const system = observability.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT;

    try {
      const result = await aiGenerateText({
        experimental_telemetry: telemetryOf("generate-json-value", observability),
        maxOutputTokens,
        model: this.getModelForStructuredJson(),
        output: Output.json({description: outputDescription, name: outputName}),
        prompt,
        system,
        temperature: temperature ?? TemperaturePresets.DETERMINISTIC,
      });

      const responseTime = DateTime.now().toMillis() - startTime;
      const tokens = readTokenUsage(result.usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt,
        requestType: "json_value",
        response: JSON.stringify(result.output),
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });

      return result.output;
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logStructuredJsonFailure({
        error,
        observability,
        prompt,
        requestType: "json_value",
        responseTime,
        startTime,
        system,
        userId,
      });
      throw error;
    }
  }

  /** Typed object from a Zod schema, `jsonSchema(...)`, or other `FlexibleSchema` (`Output.object()`). */
  async generateJsonObject<OBJECT>(options: GenerateJsonObjectOptions<OBJECT>): Promise<OBJECT> {
    const observability = await this.resolveObservability({
      ...options,
      systemPrompt: options.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT,
    });
    const {maxOutputTokens, prompt, schema, schemaDescription, schemaName, temperature, userId} =
      options;
    const startTime = DateTime.now().toMillis();
    const system = observability.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT;

    try {
      const result = await aiGenerateText({
        experimental_telemetry: telemetryOf("generate-json-object", observability),
        maxOutputTokens,
        model: this.getModelForStructuredJson(),
        output: Output.object({
          description: schemaDescription,
          name: schemaName,
          schema,
        }),
        prompt,
        system,
        temperature: temperature ?? TemperaturePresets.DETERMINISTIC,
      });

      const responseTime = DateTime.now().toMillis() - startTime;
      const tokens = readTokenUsage(result.usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt,
        requestType: "json_object",
        response: JSON.stringify(result.output),
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });

      return result.output;
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logStructuredJsonFailure({
        error,
        observability,
        prompt,
        requestType: "json_object",
        responseTime,
        startTime,
        system,
        userId,
      });
      throw error;
    }
  }

  /**
   * Typed array: the model is steered to emit `{"elements":[...]}`; the SDK validates each entry
   * and this method returns the plain array (`Output.array()`).
   */
  async generateJsonArray<ELEMENT>(
    options: GenerateJsonArrayOptions<ELEMENT>
  ): Promise<Array<ELEMENT>> {
    const observability = await this.resolveObservability({
      ...options,
      systemPrompt: options.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT,
    });
    const {element, maxOutputTokens, outputDescription, outputName, prompt, temperature, userId} =
      options;
    const startTime = DateTime.now().toMillis();
    const system = observability.systemPrompt ?? JSON_VALUE_SYSTEM_PROMPT;

    try {
      const result = await aiGenerateText({
        experimental_telemetry: telemetryOf("generate-json-array", observability),
        maxOutputTokens,
        model: this.getModelForStructuredJson(),
        output: Output.array({
          description: outputDescription,
          element,
          name: outputName,
        }),
        prompt,
        system,
        temperature: temperature ?? TemperaturePresets.DETERMINISTIC,
      });

      const responseTime = DateTime.now().toMillis() - startTime;
      const tokens = readTokenUsage(result.usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt,
        requestType: "json_array",
        response: JSON.stringify(result.output),
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });

      return result.output;
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logStructuredJsonFailure({
        error,
        observability,
        prompt,
        requestType: "json_array",
        responseTime,
        startTime,
        system,
        userId,
      });
      throw error;
    }
  }

  async *generateTextStream(options: GenerateStreamOptions): AsyncGenerator<string> {
    const observability = await this.resolveObservability(options);
    const {prompt, temperature, maxOutputTokens, userId} = options;
    const startTime = DateTime.now().toMillis();
    let fullResponse = "";

    try {
      const result = streamText({
        experimental_telemetry: telemetryOf("generate-text-stream", observability),
        maxOutputTokens,
        model: this.model,
        // textStream rethrows the error into the catch below, which records it.
        onError: streamErrorReadByCaller,
        prompt,
        system: observability.systemPrompt,
        temperature: temperature ?? this.defaultTemperature,
      });

      for await (const chunk of result.textStream) {
        fullResponse += chunk;
        yield chunk;
      }

      const responseTime = DateTime.now().toMillis() - startTime;
      const usage = await result.usage;
      const tokens = readTokenUsage(usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt,
        requestType: "general",
        response: fullResponse,
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logRequestAndTrace({
        error: error instanceof Error ? error.message : String(error),
        observability,
        prompt,
        requestType: "general",
        responseTime,
        startTime,
        userId,
      });
      throw error;
    }
  }

  async generateRemix(options: RemixOptions): Promise<string> {
    return this.generateText({
      ...this.observabilityFields(options),
      prompt: options.text,
      systemPrompt: REMIX_PROMPT,
      temperature: TemperaturePresets.BALANCED,
      userId: options.userId,
    });
  }

  async generateSummary(options: SummaryOptions): Promise<string> {
    return this.generateText({
      ...this.observabilityFields(options),
      prompt: options.text,
      systemPrompt: CONTENT_SUMMARY_PROMPT,
      temperature: TemperaturePresets.LOW,
      userId: options.userId,
    });
  }

  async translateText(options: TranslateOptions): Promise<string> {
    const {text, targetLanguage, sourceLanguage = "auto-detect", userId} = options;
    const systemPrompt = TRANSLATION_PROMPT.replace("{sourceLanguage}", sourceLanguage).replace(
      "{targetLanguage}",
      targetLanguage
    );

    return this.generateText({
      ...this.observabilityFields(options),
      prompt: text,
      systemPrompt,
      temperature: TemperaturePresets.LOW,
      userId,
    });
  }

  /**
   * Converts history rows to model messages. Ask call/result pairs are kept so the model sees what
   * it asked and how the user answered; other tool rows, approval asks, and asks still waiting for
   * an answer are skipped. Consecutive ask calls came from one step and share one assistant message.
   */
  buildMessages(prompts: GptHistoryPrompt[]): ModelMessage[] {
    const messages: ModelMessage[] = [];
    const askResults = collectAskResults(prompts);
    let askStep: {calls: ToolCallPart[]; results: ToolResultPart[]} | undefined;

    for (const prompt of prompts) {
      if (isModelAskCall(prompt)) {
        const askResult = askResults.get(prompt);
        if (!askResult || !prompt.toolCallId || !prompt.toolName) {
          continue;
        }
        if (!askStep) {
          askStep = {calls: [], results: []};
          messages.push(
            {content: askStep.calls, role: "assistant"},
            {content: askStep.results, role: "tool"}
          );
        }
        askStep.calls.push({
          input: prompt.args ?? {},
          toolCallId: prompt.toolCallId,
          toolName: prompt.toolName,
          type: "tool-call",
        });
        askStep.results.push({
          output: {type: "json", value: (askResult.result ?? null) as JSONValue},
          toolCallId: prompt.toolCallId,
          toolName: prompt.toolName,
          type: "tool-result",
        });
        continue;
      }
      askStep = undefined;

      if (prompt.type === "tool-call" || prompt.type === "tool-result") {
        continue;
      }
      // A reply still streaming (or one that failed or was stopped before any output) is not a real turn yet
      if (
        prompt.status === "streaming" ||
        ((prompt.status === "error" || prompt.status === "interrupted") &&
          !prompt.text &&
          !prompt.content?.length)
      ) {
        continue;
      }

      const role = prompt.type as "user" | "assistant" | "system";

      if (prompt.content && prompt.content.length > 0 && role === "user") {
        const parts: Array<{
          type: string;
          text?: string;
          image?: DataContent | URL;
          data?: DataContent | URL;
          filename?: string;
          mediaType?: string;
        }> = [];
        for (const part of prompt.content) {
          if (part.type === "text") {
            parts.push({text: part.text, type: "text"});
          } else if (part.type === "image") {
            logger.debug("Building image message part", {
              mediaType: part.mimeType,
              urlPrefix: part.url?.substring(0, 50),
            });
            parts.push({image: new URL(part.url), mediaType: part.mimeType, type: "image"});
          } else if (part.type === "file") {
            logger.debug("Building file message part", {
              filename: part.filename,
              mediaType: part.mimeType,
              urlPrefix: part.url?.substring(0, 50),
            });
            parts.push({
              data: new URL(part.url),
              filename: part.filename,
              mediaType: part.mimeType,
              type: "file",
            });
          }
        }
        messages.push({content: parts, role: "user"} as ModelMessage);
      } else if (role === "assistant" && prompt.content?.some((part) => part.type === "image")) {
        // The model sees a placeholder per generated image, never its bytes; providers also
        // reject empty assistant turns, so an image-only reply still has content.
        const placeholders = prompt.content
          .filter((part) => part.type === "image")
          .map(() => "[Generated image]");
        messages.push({content: [prompt.text, ...placeholders].filter(Boolean).join("\n\n"), role});
      } else if (!prompt.text && prompt.content?.length) {
        messages.push({content: "[Generated image]", role});
      } else {
        messages.push({content: prompt.text, role});
      }
    }

    return messages;
  }

  async *generateChatStream(options: GenerateChatStreamOptions): AsyncGenerator<string> {
    const observability = await this.resolveObservability({
      ...options,
      systemPrompt: options.systemPrompt ?? DEFAULT_GPT_MEMORY,
    });
    const {messages, tools, toolChoice, stopWhen, userId} = options;
    const startTime = DateTime.now().toMillis();
    let fullResponse = "";

    const promptText = messages.map((m) => `${m.role}: ${m.content}`).join("\n");

    try {
      const result = streamText({
        experimental_telemetry: telemetryOf("generate-chat-stream", observability),
        messages: messages.map((m) => ({content: m.content, role: m.role})),
        model: this.model,
        // textStream rethrows the error into the catch below, which records it.
        onError: streamErrorReadByCaller,
        stopWhen: stopWhen ?? stepCountIs(1),
        system: observability.systemPrompt ?? DEFAULT_GPT_MEMORY,
        temperature: this.defaultTemperature,
        toolChoice,
        tools,
      });

      for await (const chunk of result.textStream) {
        fullResponse += chunk;
        yield chunk;
      }

      const responseTime = DateTime.now().toMillis() - startTime;
      const usage = await result.usage;
      const tokens = readTokenUsage(usage);
      await this.logRequestAndTrace({
        inputTokens: tokens.inputTokens,
        observability,
        outputTokens: tokens.outputTokens,
        prompt: promptText,
        requestType: "general",
        response: fullResponse,
        responseTime,
        startTime,
        tokensUsed: tokens.totalTokens,
        userId,
      });
    } catch (error) {
      const responseTime = DateTime.now().toMillis() - startTime;
      await this.logRequestAndTrace({
        error: error instanceof Error ? error.message : String(error),
        observability,
        prompt: promptText,
        requestType: "general",
        responseTime,
        startTime,
        userId,
      });
      throw error;
    }
  }
}
