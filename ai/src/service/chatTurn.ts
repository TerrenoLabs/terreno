import {randomUUID} from "node:crypto";
import type {APIError} from "@terreno/api";
import {
  ASK_CANCEL_REASONS,
  ASK_SURFACES,
  type Ask,
  type AskKind,
  type AskResponse,
  type AskSurface,
  askKindsForSurface,
  type BlockError,
  type FilesAnswer,
  parseBlocks,
  type SimpleCard,
  type TurnResult,
  toSimpleCard,
  validateAskResponse,
  validateBlocks,
} from "@terreno/blocks";
import type {ModelMessage, Tool, ToolResultPart} from "ai";
import {stepCountIs, streamText} from "ai";
import type express from "express";
import {DateTime} from "luxon";
import type mongoose from "mongoose";
import {redactModelFailure, streamErrorReadByCaller} from "../harness/modelCall";
import {historyToolRefsOf, pairToolParts} from "../harness/toolModelOutput";
import {AIRequest} from "../models/aiRequest";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory, LINKED_HISTORY} from "../models/gptHistory";
import {getProjectModel} from "../models/project";
import {getObservabilityApp} from "../observability/observabilityAppRegistry";
import type {PromptVersionRef, SpanRecord} from "../observability/types";
import type {
  AskOrigin,
  GptHistoryAskStatus,
  GptHistoryDocument,
  GptHistoryPendingAsk,
  GptHistoryPrompt,
  GptRouteOptions,
  HostAction,
  MessageContentPart,
  UiBlocksOptions,
} from "../types";
import {AIService, createTraceId} from "./aiService";
import {
  askFilesModelOutput,
  invalidAskResponseError,
  resolveAskFiles,
  storedFilesAnswer,
} from "./askFiles";
import {type AskIdentityFrame, askIdentityFrame, askIdentityOf} from "./askIdentity";
import {
  approvalAskInput,
  askKindFromToolName,
  askToolName,
  buildAsksSystemPrompt,
  completePausedTurn,
  createAskTools,
  deniedApprovalReasons,
  parseAsk,
  resolveAskKinds,
  resolveMaxFileSizeBytes,
  toStoredMessages,
} from "./asks";
import {eligibleChatTools} from "./chatToolEligibility";
import {assertFileUploadsEnabled} from "./fileUploadsGate";
import {fillMissingActionIds} from "./fillActionIds";
import {
  createGenerateImageTool,
  GENERATE_IMAGE_TOOL_NAME,
  IMAGE_OUTPUT_PROVIDER_OPTIONS,
  isImageOutputModel,
} from "./generateImageTool";
import type {GptChatViewState} from "./gptViewState";
import {createKeyedModel} from "./keyedModel";
import {
  durableEngineError,
  isSupersededSendError,
  onLegacyEngine,
  supersededSendError,
} from "./legacyEngine";
import {
  COMPACT_SURFACE_SYSTEM_PROMPT,
  TITLE_GENERATION_PROMPT,
  UI_BLOCKS_REPAIR_SYSTEM_PROMPT,
  uiBlocksSystemPrompt,
} from "./prompts";
import {
  aiLog,
  chatError,
  clientIdToken,
  fileLogRef,
  logFailureRef,
  logToken,
  modelLogToken,
  publicDetail,
  signedUrlOrStored,
  uploadToStorage,
} from "./safeLog";
import {sanitizeBlocksText} from "./sanitizeHtml";
import {resolveTurnSkills} from "./skills";
import {interruptedResultsFor, interruptRunningTurn, registerRunningTurn} from "./turnInterrupts";

export const DEMO_RESPONSE =
  "This is demo mode. To use AI features, paste your Gemini API key in Settings.";

interface ChatTurnAskEvent {
  ask: AskCall & {simple: SimpleCard; turnTaskId?: string};
  /** The conversation that waits on the ask, so a client can answer before `{done}` arrives. */
  historyId: string;
}

interface ChatTurnAskResolvedEvent {
  /** The settled ask and, on the durable engine, the turn that asked it. */
  askResolved: {action: AskResponse["action"]} & AskIdentityFrame;
}

interface ChatTurnDoneEvent {
  done: true;
  historyId?: string;
  /** The ask the turn ends waiting on, and the turn that asked it when the engine records it. */
  pendingAsk?: AskIdentityFrame;
  title?: string;
}

interface ChatTurnErrorEvent {
  error: string;
  /** The opaque ref the server logged the failure under, for a failure whose text it withholds. */
  errorRef?: string;
  /**
   * Set on every `{error}` the durable engine's `/gpt/prompt` route sends (D83): `true` when the
   * request ended before the prompt was accepted, so nothing was recorded and a client neither
   * resumes nor waits for it; `false` when the turn was accepted (started or queued) and then
   * failed. The legacy engine never sets it.
   */
  refused?: boolean;
}

interface ChatTurnFileEvent {
  /**
   * `gcsKey` is set only inside the durable engine, like an image's; clients never receive it. A
   * file the durable engine kept in pieces carries `id`, the same on every replay, which a client
   * keys the frame by instead of its `url`; once its pieces expired, the frame stays in place with
   * `expired: true` and an empty `url`. `toolCallId` names the durable engine's tool call whose
   * result sent the file, so parallel calls keep their own files.
   */
  file: {
    expired?: boolean;
    filename: string;
    gcsKey?: string;
    id?: string;
    mimeType: string;
    toolCallId?: string;
    url: string;
  };
}

interface ChatTurnImageEvent {
  /**
   * `gcsKey` is set only inside the durable engine, on an image whose `url` must be signed before
   * it is sent (`signFrames`); a frame a client receives never carries it. `toolCallId` names the
   * durable engine's tool call whose result sent the image.
   */
  image: {gcsKey?: string; mimeType: string; toolCallId?: string; url: string};
}

interface ChatTurnBlocksEvent {
  blocks: {errors: BlockError[]; ok: boolean; warnings: BlockError[]};
}

interface ChatTurnStartedEvent {
  historyId: string;
  /** The `x-request-id` of the send that started this turn, so a client can tell its own turn. */
  requestId?: string;
  started: true;
  streamId: string;
}

interface ChatTurnTextEvent {
  text: string;
}

interface ChatTurnReplaceTextEvent {
  /** `"text"` restarts a reply this stream sent; `true` replaces what a resuming client shows. */
  replace: "text" | true;
  text: string;
}

interface ChatTurnToolCallEvent {
  toolCall: {args: unknown; toolCallId: string; toolName: string};
}

interface ChatTurnToolResultEvent {
  toolResult: {result: unknown; toolCallId: string; toolName: string};
}

/** The user stopped this turn; `{done}` follows. */
interface ChatTurnInterruptedEvent {
  interrupted: true;
}

/** The chat's whole state, sent to clients that opted in with `x-terreno-chat-view: 1`. */
interface ChatTurnViewEvent {
  view: GptChatViewState;
}

/** Durable engine: the prompt is accepted and waits behind the running turn (D54). */
interface ChatTurnQueuedEvent {
  historyId: string;
  queued: true;
  requestId: string;
}

export type ChatTurnEvent =
  | ChatTurnAskEvent
  | ChatTurnViewEvent
  | ChatTurnQueuedEvent
  | ChatTurnInterruptedEvent
  | ChatTurnAskResolvedEvent
  | ChatTurnBlocksEvent
  | ChatTurnDoneEvent
  | ChatTurnReplaceTextEvent
  | ChatTurnErrorEvent
  | ChatTurnFileEvent
  | ChatTurnImageEvent
  | ChatTurnStartedEvent
  | ChatTurnTextEvent
  | ChatTurnToolCallEvent
  | ChatTurnToolResultEvent;

const DEFAULT_STREAM_PERSIST_INTERVAL_MS = 1000;
// Bump `updated` even without new text so long tool calls do not look stale to resumers.
const STREAM_HEARTBEAT_MS = 10_000;
const DURABLE_URL_PATTERN = /^(https?:|data:)/i;
const DATA_URL_PATTERN = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/s;

/** Receives a turn's events. `open` runs once, before the first event. */
export interface ChatTurnSink {
  /** `id` becomes the frame's SSE `id:` line (the durable engine sends the event seq). */
  emit: (event: ChatTurnEvent, meta?: {id?: number}) => void;
  open: () => void;
  /**
   * Takes the next frame id of event `id` without writing a frame, for a slot of a turn's ending
   * that holds none (`endingSlots`). Only a sink that numbers its frames needs it.
   */
  skipId?: (id: number) => void;
}

interface ChatAttachment {
  filename?: string;
  mimeType?: string;
  type?: string;
  url?: string;
}

export interface GeneratedImageFile {
  base64: string;
  mediaType: string;
}

interface GeneratedImage {
  /** Storage key of an image the `generate_image` tool stored. */
  gcsKey?: string;
  mimeType: string;
  url: string;
}

export interface AskAnswer {
  response: Record<string, unknown>;
  toolCallId: string;
  /** The turn that asked, as the view named it; an answer to an earlier ask of the same call id is stale. */
  turnTaskId?: string;
}

/**
 * An ask the turn can pause on. An approval ask (`origin: "approval"`) is made by the server for
 * a host tool call that needs approval: its `toolCallId` is the AI SDK `approvalId` and
 * `toolName` is the host tool.
 */
type AskCall = Ask & {origin?: AskOrigin; toolCallId: string; toolName?: string};

interface ResolvedAsk {
  action: AskResponse["action"];
  kind: AskKind;
  origin?: AskOrigin;
  toolCallId: string;
  toolName?: string;
}

/** A checked answer to the pending ask, resolved once the turn's tools and prompt are ready. */
interface PendingAnswer {
  /** The pending ask as stored, put back when the turn fails before the client sees any output. */
  pendingAsk: GptHistoryPendingAsk;
  result: AskResponse;
  status: GptHistoryAskStatus;
  toolCallId: string;
  toolName: string;
}

interface TurnStart {
  answer?: PendingAnswer;
  history: GptHistoryDocument;
  /** True when the turn starts a conversation, which is inserted with the turn's rows. */
  isNewHistory: boolean;
  logPrompt: string;
  messages: ModelMessage[];
  /**
   * The paused turn's `promptIndex` when this turn answers its ask. A prompt turn's is known only
   * once its rows are appended.
   */
  promptIndex?: number;
  replayedMessages: ModelMessage[];
  resolvedAsk?: ResolvedAsk;
  titlePrompt: string;
  /** The turn's new rows so far: the user's message for a prompt, none for an answer. */
  rows: GptHistoryPrompt[];
}

/** What the turn streamed so far. The rows are appended together when the turn ends or fails. */
interface TurnRecord {
  askCalls: AskCall[];
  fullResponse: string;
  generatedImages: GeneratedImage[];
  /** True once the client was sent any of the model's output. Errors do not count. */
  hasOutput: boolean;
  rows: GptHistoryPrompt[];
  /** True once assistant text was sent. A later rewrite then uses `{replace}` instead of `{text}`. */
  textDelivered: boolean;
  /** The last error the model stream reported, which it streams instead of throwing. */
  streamError?: string;
  /**
   * Text a reload should show right now: committed reply text plus the current step, unless that
   * step is calling a tool.
   */
  streamingText: string;
}

type StreamPart = {type: string; [key: string]: unknown};

const isGeneratedImageFile = (value: unknown): value is GeneratedImageFile =>
  typeof value === "object" &&
  value !== null &&
  "base64" in value &&
  typeof value.base64 === "string" &&
  "mediaType" in value &&
  typeof value.mediaType === "string" &&
  value.mediaType.startsWith("image/");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * True when a provider marks a generated file as part of the model's thinking. Gemini image models
 * (e.g. gemini-3-pro-image) draw draft images while they reason and return them tagged
 * `thought: true`, under the `google` or `vertex` metadata key. The final image is usually the same
 * picture with different bytes, so showing drafts makes one image appear twice.
 *
 * @param providerMetadata The `providerMetadata` of a stream `file` part or step content part.
 * @returns Whether any provider namespace flags the file as a thought.
 */
const isThoughtFile = (providerMetadata: unknown): boolean =>
  isRecord(providerMetadata) &&
  Object.values(providerMetadata).some(
    (namespace) => isRecord(namespace) && namespace.thought === true
  );

/**
 * The images a reply keeps from the files a model returned, as the in-request stream picks them:
 * final images once each, and the last draft (thought) image only when there is no final one.
 */
export const replyImagesOf = (
  files: ReadonlyArray<{file: unknown; providerMetadata?: unknown}>
): GeneratedImageFile[] => {
  const images: GeneratedImageFile[] = [];
  let lastThought: GeneratedImageFile | undefined;
  for (const {file, providerMetadata} of files) {
    if (!isGeneratedImageFile(file)) {
      continue;
    }
    if (isThoughtFile(providerMetadata)) {
      lastThought = file;
    } else if (!images.some((image) => image.base64 === file.base64)) {
      images.push(file);
    }
  }
  return images.length === 0 && lastThought ? [lastThought] : images;
};

/** The tool name an ask's rows store: the host tool for an approval ask, else `ask_<kind>`. */
const askRowToolName = (ask: {kind: AskKind; toolName?: string}): string =>
  ask.toolName ?? askToolName(ask.kind);

/** The fields that mark an ask as an approval, or none for an ask the model made. */
const approvalFieldsOf = (ask: {
  origin?: AskOrigin;
  toolName?: string;
}): {origin?: AskOrigin; toolName?: string} =>
  ask.origin === "approval" ? {origin: ask.origin, toolName: ask.toolName} : {};

const trailingActionBlob = /\{[\s\S]*?"action"[\s\S]*?\}\s*$/;

/**
 * Drop a trailing JSON action blob the model leaked after its reply. A reply that is itself the
 * object, including a JSON block document, stays intact.
 *
 * @internal Shared with the harness chat, which builds the reply by the same rule.
 */
export const cleanStepText = (text: string): string => {
  const trimmed = text.trim();
  const match = trailingActionBlob.exec(trimmed);
  if (!match || match.index === undefined) {
    return trimmed;
  }
  const before = trimmed.slice(0, match.index).trim();
  if (!before || parseBlocks(match[0]).ok) {
    return trimmed;
  }
  return before;
};

/**
 * Resolve the AIService for a request. Priority:
 * 1. Per-request API key via `x-ai-api-key` header (creates a temporary AIService via createModelFn)
 * 2. Specific model requested + server-side model factory (creates a temporary AIService via createServerModelFn)
 * 3. Pre-configured aiService from route options
 * 4. undefined (triggers demo mode response)
 */
export const resolveAiService = (
  req: express.Request,
  options: GptRouteOptions,
  modelId?: string,
  storedApiKey?: string
): AIService | undefined => {
  const perRequestKey = (req.headers["x-ai-api-key"] as string | undefined) || storedApiKey;
  if (perRequestKey && options.createModelFn) {
    return new AIService({
      model: createKeyedModel({
        apiKey: perRequestKey,
        createModelFn: options.createModelFn,
        modelId,
      }),
    });
  }
  if (modelId && options.createServerModelFn) {
    const serverModel = options.createServerModelFn(modelId);
    if (serverModel) {
      return new AIService({model: serverModel});
    }
  }
  return options.aiService;
};

/**
 * Generate a short title for a conversation using a cheap model call. The call sends the chat's
 * first prompt and reply, so a sensitive chat's title call keeps them out of the request log.
 */
export const generateTitle = async (
  prompt: string,
  response: string,
  aiService: AIService,
  options: GptRouteOptions,
  perRequestApiKey?: string,
  observability?: {sensitive?: boolean}
): Promise<string | undefined> => {
  try {
    let titleService = aiService;
    if (options.titleModelId) {
      if (options.createModelFn && perRequestApiKey) {
        titleService = new AIService({
          model: createKeyedModel({
            apiKey: perRequestApiKey,
            createModelFn: options.createModelFn,
            modelId: options.titleModelId,
          }),
        });
      } else if (options.createServerModelFn) {
        const titleModel = options.createServerModelFn(options.titleModelId);
        if (titleModel) {
          titleService = new AIService({model: titleModel});
        }
      }
    }
    const conversationSnippet = `User: ${prompt}\nAssistant: ${response.substring(0, 500)}`;
    const title = await titleService.generateText({
      prompt: conversationSnippet,
      ...(observability?.sensitive ? {sensitive: true} : {}),
      skipTrace: true,
      systemPrompt: TITLE_GENERATION_PROMPT,
      temperature: 0.3,
    });
    return title.trim().replace(/^["']|["']$/g, "");
  } catch {
    return undefined;
  }
};

export const parseAskAnswer = (value: unknown): AskAnswer => {
  if (!isRecord(value)) {
    throw chatError({status: 400, title: "askResponse must be an object"});
  }
  const {toolCallId, turnTaskId, ...response} = value;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) {
    throw chatError({status: 400, title: "askResponse.toolCallId is required"});
  }
  if (turnTaskId !== undefined && (typeof turnTaskId !== "string" || turnTaskId.length === 0)) {
    throw chatError({status: 400, title: "askResponse.turnTaskId must be a non-empty string"});
  }
  return {response, toolCallId, ...(turnTaskId ? {turnTaskId} : {})};
};

/** Checks which kind of turn the body asks for. Throws a 400 when it is neither or both. */
const parseTurnBody = ({
  askKinds,
  body,
}: {
  askKinds: AskKind[];
  body: Record<string, unknown>;
}): AskAnswer | undefined => {
  const {askResponse, attachments, historyId, prompt} = body;
  const hasPrompt = typeof prompt === "string" && prompt.length > 0;
  const askAnswer =
    askKinds.length > 0 && askResponse !== undefined && askResponse !== null
      ? parseAskAnswer(askResponse)
      : undefined;
  if (!askAnswer) {
    if (!hasPrompt) {
      throw chatError({status: 400, title: "prompt is required"});
    }
    return undefined;
  }
  if (hasPrompt) {
    throw chatError({status: 400, title: "Send either prompt or askResponse, not both"});
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    throw chatError({status: 400, title: "attachments cannot be sent with askResponse"});
  }
  if (!historyId) {
    throw chatError({status: 400, title: "historyId is required with askResponse"});
  }
  return askAnswer;
};

/** The body's `surface`, `"full"` when it sends none. Throws a 400 for any other value. */
export const parseSurface = (surface: unknown): AskSurface => {
  if (surface === undefined || surface === null) {
    return "full";
  }
  const knownSurface = ASK_SURFACES.find((candidate) => candidate === surface);
  if (!knownSurface) {
    throw chatError({
      // Fixed text, so it reaches the client (D85); it lists ASK_SURFACES.
      detail: publicDetail("Send one of: full, compact."),
      status: 400,
      title: "surface is not a known surface",
    });
  }
  return knownSurface;
};

/**
 * The history a request runs in. `createIfMissing` is for `/gpt/prompt`: a well-formed id that
 * names no history is a new chat the client minted, so it comes back as an unsaved history with
 * that `_id` owned by the caller. A soft-deleted id stays a 404, another user's id a 403.
 */
export const loadHistory = async ({
  createIfMissing = false,
  historyId,
  projectId,
  userId,
}: {
  createIfMissing?: boolean;
  historyId: unknown;
  projectId: unknown;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<GptHistoryDocument> => {
  if (!historyId) {
    return new GptHistory({prompts: [], userId, ...(projectId ? {projectId} : {})});
  }
  // The id arrives as the ObjectId's hex string. An object here would be read as a query
  // operator, and any other string would surface as a CastError 500.
  if (typeof historyId !== "string" || !/^[0-9a-fA-F]{24}$/.test(historyId)) {
    throw chatError({status: 400, title: "historyId is not valid"});
  }
  const history = await GptHistory.findById(historyId);
  if (!history) {
    const isSoftDeleted =
      createIfMissing && (await GptHistory.exists({_id: historyId, deleted: true}));
    if (!createIfMissing || isSoftDeleted) {
      throw chatError({status: 404, title: "History not found"});
    }
    return new GptHistory({
      _id: historyId,
      prompts: [],
      userId,
      ...(projectId ? {projectId} : {}),
    });
  }
  if (history.userId.toString() !== userId?.toString()) {
    throw chatError({status: 403, title: "Not authorized to access this history"});
  }
  return history;
};

/**
 * The history a legacy-engine request names, under D7's rules: another user's history is a 403;
 * a soft-deleted one, or an unknown one an answer names, a 404; an unknown, well-formed id a
 * prompt names is a new chat (not saved here). A history that runs on the durable engine is a 409.
 * Every legacy request checks it before it answers, demo mode included.
 */
const loadLegacyTurnHistory = async ({
  body,
  isAnswer,
  userId,
}: {
  body: Record<string, unknown>;
  isAnswer: boolean;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<GptHistoryDocument> => {
  const loaded = await loadHistory({
    createIfMissing: !isAnswer,
    historyId: body.historyId,
    projectId: body.projectId,
    userId,
  });
  if (loaded.conversationId) {
    throw durableEngineError();
  }
  return loaded;
};

/** Whether a save failed because another request inserted the same `_id` first. */
export const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as {code?: unknown}).code === 11000;

/**
 * The 409 for an answer that names a tool call the conversation is not waiting on. The detail is
 * fixed: the call id is the caller's text, and an error's detail reaches the framework's log and
 * error tracking.
 */
export const staleAskError = (): APIError =>
  chatError({
    detail: publicDetail("The answered tool call is not the ask this conversation is waiting on."),
    status: 409,
    title: "This ask is no longer pending",
  });

/*
 * The ask updates below are pipeline updates because MongoDB rejects `$push` and a positional
 * `$set` on the same array in one update. Values go in through `$literal` so a string that starts
 * with `$` is not read as a field path.
 */

/** Inside a `$map` over `prompts` as `row`: true for the ask's call row while it has `status`. */
const isAskCallRow = ({
  status,
  toolCallId,
}: {
  status: GptHistoryAskStatus;
  toolCallId: string;
}): Record<string, unknown> => ({
  $and: [
    {$eq: ["$$row.type", "tool-call"]},
    {$eq: ["$$row.toolCallId", {$literal: toolCallId}]},
    {$eq: ["$$row.ask.status", {$literal: status}]},
  ],
});

/** A `$map` over `rows` that sets the ask's call row from status `from` to status `to`. */
const withAskCallStatus = ({
  from,
  rows,
  to,
  toolCallId,
}: {
  from: GptHistoryAskStatus;
  rows: unknown;
  to: GptHistoryAskStatus;
  toolCallId: string;
}): Record<string, unknown> => {
  const markedRow = {
    $mergeObjects: ["$$row", {ask: {$mergeObjects: ["$$row.ask", {status: {$literal: to}}]}}],
  };
  return {
    $map: {
      as: "row",
      in: {$cond: [isAskCallRow({status: from, toolCallId}), markedRow, "$$row"]},
      input: rows,
    },
  };
};

/** `prompts` with the ask's call row marked `status` and its result row appended. */
const promptsWithAskResult = ({
  result,
  status,
  toolCallId,
  toolName,
}: {
  result: AskResponse;
  status: GptHistoryAskStatus;
  toolCallId: string;
  toolName: string;
}): Record<string, unknown> => {
  const resultRow: GptHistoryPrompt = {
    result,
    text: `Tool result: ${toolName}`,
    toolCallId,
    toolName,
    type: "tool-result",
  };
  const markedRows = withAskCallStatus({
    from: "pending",
    rows: "$prompts",
    to: status,
    toolCallId,
  });
  return {$concatArrays: [markedRows, [{$literal: resultRow}]]};
};

/**
 * Clears the pending ask, stores its result row, and marks its call row in one atomic update, so
 * an ask resolves once even when two requests answer it at the same time. Returns null when the
 * conversation no longer waits on this ask.
 */
const resolvePendingAsk = async ({
  history,
  result,
  status,
  toolCallId,
  toolName,
}: {
  history: GptHistoryDocument;
  result: AskResponse;
  status: GptHistoryAskStatus;
  toolCallId: string;
  toolName: string;
}): Promise<GptHistoryDocument | null> =>
  GptHistory.findOneAndUpdate(
    onLegacyEngine({_id: history._id, "pendingAsk.toolCallId": toolCallId}),
    [
      {
        $set: {
          prompts: promptsWithAskResult({result, status, toolCallId, toolName}),
          updated: {$literal: DateTime.now().toJSDate()},
        },
      },
      {$unset: "pendingAsk"},
    ],
    {returnDocument: "after", updatePipeline: true}
  );

/**
 * Undoes `resolvePendingAsk` for an answer whose turn failed before the client saw any output, so
 * the user can answer again. Only applies while the conversation is as the answer left it: no
 * ask is pending and it still has `rowCount` rows, the last being the answer's result row.
 * Returns whether it applied.
 */
const restorePendingAsk = async ({
  answer,
  history,
  rowCount,
}: {
  answer: PendingAnswer;
  history: GptHistoryDocument;
  /** The row count right after the answer was stored. */
  rowCount: number;
}): Promise<boolean> => {
  try {
    const restored = await GptHistory.findOneAndUpdate(
      onLegacyEngine({_id: history._id, pendingAsk: null, prompts: {$size: rowCount}}),
      [
        {
          $set: {
            pendingAsk: {$literal: answer.pendingAsk},
            prompts: withAskCallStatus({
              from: answer.status,
              rows: {$slice: ["$prompts", rowCount - 1]},
              to: "pending",
              toolCallId: answer.toolCallId,
            }),
          },
        },
      ],
      {returnDocument: "after", updatePipeline: true}
    );
    return restored !== null;
  } catch (error) {
    logFailureRef({
      context: {
        historyId: logToken(history._id.toString()),
        toolCallId: clientIdToken(answer.toolCallId),
      },
      error,
      message: "Failed to put back an ask whose answer's turn failed",
    });
    return false;
  }
};

/**
 * Cancels an ask whose call row was saved pending by a turn that failed before making it the
 * pending ask, so no row waits on an ask the conversation does not.
 */
const cancelUnclaimedAsk = async ({
  ask,
  history,
}: {
  ask: AskCall;
  history: GptHistoryDocument;
}): Promise<void> => {
  const {toolCallId} = ask;
  try {
    await GptHistory.findOneAndUpdate(
      onLegacyEngine({
        _id: history._id,
        "pendingAsk.toolCallId": {$ne: toolCallId},
        prompts: {$elemMatch: {"ask.status": "pending", toolCallId, type: "tool-call"}},
      }),
      [
        {
          $set: {
            prompts: promptsWithAskResult({
              result: {action: "cancel"},
              status: "cancelled",
              toolCallId,
              toolName: askRowToolName(ask),
            }),
          },
        },
      ],
      {updatePipeline: true}
    );
  } catch (error) {
    logFailureRef({
      context: {
        historyId: logToken(history._id.toString()),
        toolCallId: clientIdToken(toolCallId),
      },
      error,
      message: "Failed to cancel an ask a failed turn left pending",
    });
  }
};

/** How many times a new message retries cancelling an ask that other requests keep replacing. */
const MAX_CANCEL_ATTEMPTS = 3;

/**
 * Cancels the pending ask because the user sent a message instead of answering. When another
 * request resolves the ask first, the message goes ahead as a normal prompt on the reloaded
 * history, cancelling any ask that took its place.
 */
const cancelPendingAsk = async (
  loaded: GptHistoryDocument
): Promise<{history: GptHistoryDocument; resolvedAsk?: ResolvedAsk}> => {
  let history = loaded;
  for (let attempt = 0; attempt < MAX_CANCEL_ATTEMPTS && history.pendingAsk; attempt++) {
    const pending = history.pendingAsk;
    const {kind, toolCallId} = pending;
    const cancelled = await resolvePendingAsk({
      history,
      result: {action: "cancel", reason: ASK_CANCEL_REASONS.userSentMessage},
      status: "cancelled",
      toolCallId,
      toolName: askRowToolName(pending),
    });
    if (cancelled) {
      return {
        history: cancelled,
        resolvedAsk: {action: "cancel", kind, toolCallId, ...approvalFieldsOf(pending)},
      };
    }
    const reloaded = await GptHistory.findById(history._id);
    if (!reloaded) {
      throw chatError({status: 404, title: "History not found"});
    }
    history = reloaded;
  }
  if (history.pendingAsk) {
    aiLog.warn("Sent a message without cancelling an ask that other requests kept replacing", {
      historyId: logToken(history._id.toString()),
      toolCallId: clientIdToken(history.pendingAsk.toolCallId),
    });
  }
  return {history};
};

/**
 * Appends the turn's rows in one atomic `$push`, so rows another turn saved meanwhile are kept.
 * A new conversation is inserted with its rows instead. Returns the saved history and the index
 * of the turn's first row.
 *
 * @internal Exported for tests.
 */
export const appendTurnRows = async ({
  history,
  isNewHistory,
  projectId,
  rows,
  unlessStreamId,
}: {
  history: GptHistoryDocument;
  isNewHistory: boolean;
  projectId: unknown;
  rows: GptHistoryPrompt[];
  /**
   * A retried send's request id on the turn's first save: the rows are appended only while no row
   * carries it, in the same write, so a stale holder of the send's claim never saves the send a
   * second time beside the request that took its claim over (D86).
   */
  unlessStreamId?: string;
}): Promise<{firstRowIndex: number; history: GptHistoryDocument}> => {
  const unanswered = unlessStreamId ? {"prompts.streamId": {$ne: unlessStreamId}} : {};
  /** The error for an append that matched nothing: another request answered the send first. */
  const answeredElsewhere = async (): Promise<boolean> =>
    unlessStreamId !== undefined &&
    (await GptHistory.exists({_id: history._id, "prompts.streamId": unlessStreamId})) !== null;
  if (isNewHistory) {
    history.prompts.push(...rows);
    try {
      await history.save();
      return {firstRowIndex: 0, history};
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
    // A concurrent first send with the same client-minted id saved the history first, so this
    // turn appends to it, but only when the caller owns it.
    const appended = await GptHistory.findOneAndUpdate(
      onLegacyEngine({_id: history._id, userId: history.userId, ...unanswered}),
      {$push: {prompts: {$each: rows}}, $set: {updated: DateTime.now().toJSDate()}},
      {returnDocument: "after"}
    );
    if (!appended) {
      if (await answeredElsewhere()) {
        throw supersededSendError();
      }
      throw (await GptHistory.exists({_id: history._id, ...LINKED_HISTORY}))
        ? durableEngineError()
        : chatError({status: 403, title: "Not authorized to access this history"});
    }
    return {firstRowIndex: appended.prompts.length - rows.length, history: appended};
  }
  if (projectId && !history.projectId) {
    await GptHistory.updateOne(onLegacyEngine({_id: history._id, projectId: null}), {
      $set: {projectId},
    });
  }
  if (rows.length === 0) {
    return {firstRowIndex: history.prompts.length, history};
  }
  const saved = await GptHistory.findOneAndUpdate(
    onLegacyEngine({_id: history._id, ...unanswered}),
    {$push: {prompts: {$each: rows}}, $set: {updated: DateTime.now().toJSDate()}},
    {returnDocument: "after"}
  );
  if (!saved) {
    if (await answeredElsewhere()) {
      throw supersededSendError();
    }
    throw (await GptHistory.exists({_id: history._id}))
      ? durableEngineError()
      : chatError({status: 404, title: "History not found"});
  }
  return {firstRowIndex: saved.prompts.length - rows.length, history: saved};
};

/**
 * Stores the generated title unless another turn titled the conversation first, and returns the
 * title the conversation ends up with.
 */
const saveTitle = async ({
  history,
  title,
}: {
  history: GptHistoryDocument;
  title: string;
}): Promise<string | undefined> => {
  const titled = await GptHistory.findOneAndUpdate(
    onLegacyEngine({_id: history._id, title: {$in: [null, ""]}}),
    {$set: {title}},
    {returnDocument: "after"}
  );
  if (titled) {
    return titled.title;
  }
  const current = await GptHistory.findById(history._id);
  return current?.title ?? undefined;
};

/**
 * Makes the ask the conversation's pending ask in one atomic update, unless another turn's ask is
 * already pending: then the ask is answered with `cancel` (`one_ask_at_a_time`) instead, so two
 * turns that pause at the same time cannot overwrite each other. The ask's call row must already
 * be saved. Returns whether the ask became the pending ask.
 */
const claimPendingAsk = async ({
  ask,
  history,
  promptIndex,
  responseMessages,
}: {
  ask: AskCall & {simple: SimpleCard};
  history: GptHistoryDocument;
  /** How many leading rows replay as the paused turn's history, its user message included. */
  promptIndex: number;
  responseMessages: ModelMessage[];
}): Promise<boolean> => {
  const {input, kind, simple, toolCallId} = ask;
  const waitsOnNoAsk = {$eq: [{$ifNull: ["$pendingAsk", null]}, null]};
  const approval = approvalFieldsOf(ask);
  const pendingAsk = {
    created: {$literal: DateTime.now().toJSDate()},
    input: {$literal: input},
    kind: {$literal: kind},
    promptIndex: {$literal: promptIndex},
    responseMessages: {$literal: responseMessages},
    simple: {$literal: simple},
    toolCallId: {$literal: toolCallId},
    ...(approval.origin
      ? {
          approvalId: {$literal: toolCallId},
          origin: {$literal: approval.origin},
          toolName: {$literal: approval.toolName},
        }
      : {}),
  };
  const cancelledPrompts = promptsWithAskResult({
    result: {action: "cancel", reason: ASK_CANCEL_REASONS.oneAskAtATime},
    status: "cancelled",
    toolCallId,
    toolName: askRowToolName(ask),
  });
  const saved = await GptHistory.findOneAndUpdate(
    onLegacyEngine({_id: history._id}),
    [
      {
        $set: {
          pendingAsk: {$cond: [waitsOnNoAsk, pendingAsk, "$pendingAsk"]},
          prompts: {$cond: [waitsOnNoAsk, "$prompts", cancelledPrompts]},
        },
      },
    ],
    {returnDocument: "after", updatePipeline: true}
  );
  return saved?.pendingAsk?.toolCallId === toolCallId;
};

/**
 * Reject attachment URLs that only exist on the client (blob:, file:, content:, ph:, ...).
 * They cannot be read by the model provider or reloaded from history later.
 */
export const validateAttachments = (attachments: unknown): ChatAttachment[] => {
  if (attachments === undefined || attachments === null) {
    return [];
  }
  if (!Array.isArray(attachments)) {
    throw chatError({status: 400, title: "attachments must be an array"});
  }
  for (const attachment of attachments as ChatAttachment[]) {
    if (attachment?.type !== "image" && attachment?.type !== "file") {
      continue;
    }
    if (typeof attachment.url !== "string" || !DURABLE_URL_PATTERN.test(attachment.url)) {
      const scheme =
        typeof attachment.url === "string" ? (attachment.url.split(":")[0] ?? "") : "missing";
      throw chatError({
        detail:
          `Attachment "${attachment.filename ?? attachment.type}" uses a "${scheme}" URL. ` +
          "Upload the file first (POST /files/upload) or send it as a data: URL.",
        status: 400,
        title: "Attachment URL must be an http(s) or data: URL",
      });
    }
  }
  return attachments as ChatAttachment[];
};

const decodeDataUrl = (url: string): {buffer: Buffer; mimeType?: string} | undefined => {
  const match = DATA_URL_PATTERN.exec(url);
  if (!match) {
    return undefined;
  }
  const [, mimeType, , base64Flag, payload] = match;
  const buffer = base64Flag
    ? Buffer.from(payload, "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  return {buffer, mimeType: mimeType || undefined};
};

/** Build model and history content parts, uploading data: attachments when storage is configured. */
export const buildAttachmentParts = async ({
  attachments,
  fileStorageService,
  userId,
}: {
  attachments: ChatAttachment[];
  fileStorageService?: GptRouteOptions["fileStorageService"];
  userId?: mongoose.Types.ObjectId;
}): Promise<{modelParts: MessageContentPart[]; storedParts: MessageContentPart[]}> => {
  const modelParts: MessageContentPart[] = [];
  const storedParts: MessageContentPart[] = [];
  for (const attachment of attachments) {
    if (attachment.type !== "image" && attachment.type !== "file") {
      continue;
    }
    const url = attachment.url as string;
    const modelPart: MessageContentPart =
      attachment.type === "image"
        ? {mimeType: attachment.mimeType, type: "image", url}
        : {
            filename: attachment.filename,
            mimeType: attachment.mimeType as string,
            type: "file",
            url,
          };
    modelParts.push(modelPart);

    const decoded = url.startsWith("data:") ? decodeDataUrl(url) : undefined;
    if (!fileStorageService || !("upload" in fileStorageService) || !userId || !decoded) {
      storedParts.push(modelPart);
      continue;
    }
    const mimeType = attachment.mimeType ?? decoded.mimeType ?? "application/octet-stream";
    const extension = mimeType.split("/")[1]?.split("+")[0] ?? "bin";
    const uploaded = await uploadToStorage({
      upload: () =>
        fileStorageService.upload({
          buffer: decoded.buffer,
          filename: attachment.filename ?? `attachment-${DateTime.now().toMillis()}.${extension}`,
          mimeType,
          userId,
        }),
    });
    storedParts.push({...modelPart, gcsKey: uploaded.gcsKey, url: uploaded.url});
  }
  return {modelParts, storedParts};
};

const toPlainPrompt = (prompt: GptHistoryPrompt): GptHistoryPrompt => {
  const maybeSubdoc = prompt as GptHistoryPrompt & {toObject?: () => GptHistoryPrompt};
  return typeof maybeSubdoc.toObject === "function" ? maybeSubdoc.toObject() : prompt;
};

/** The stored keys among `keys` that name a live upload of `ownerId`. */
export const ownedUploadKeys = async (
  keys: string[],
  ownerId: mongoose.Types.ObjectId | undefined
): Promise<Set<string>> => {
  if (keys.length === 0 || !ownerId) {
    return new Set();
  }
  const attachments = await FileAttachment.find({
    deleted: false,
    gcsKey: {$in: keys},
    userId: ownerId,
  })
    .select({gcsKey: 1})
    .lean();
  return new Set(attachments.map((attachment) => attachment.gcsKey));
};

/**
 * Swap stored attachment references for short-lived signed URLs the model provider can fetch.
 * Only a key whose upload belongs to the conversation's owner is signed, as `GET /files/*gcsKey`
 * requires; any other part keeps its stored URL.
 */
export const resolveStoredAttachmentUrls = async (
  prompts: GptHistoryPrompt[],
  ownerId: mongoose.Types.ObjectId | undefined,
  fileStorageService?: GptRouteOptions["fileStorageService"]
): Promise<GptHistoryPrompt[]> => {
  if (!fileStorageService || !("getSignedUrl" in fileStorageService)) {
    return prompts;
  }
  const storedKeys = prompts.flatMap((prompt) =>
    (prompt.content ?? []).flatMap((part) =>
      part.type !== "text" && part.gcsKey ? [part.gcsKey] : []
    )
  );
  const ownedKeys = await ownedUploadKeys(storedKeys, ownerId);
  return Promise.all(
    prompts.map(async (prompt) => {
      if (!prompt.content?.some((part) => part.type !== "text" && part.gcsKey)) {
        return prompt;
      }
      const plain = toPlainPrompt(prompt);
      const content = await Promise.all(
        (plain.content ?? []).map(async (part) => {
          if (part.type === "text" || !part.gcsKey) {
            return part;
          }
          if (!ownedKeys.has(part.gcsKey)) {
            aiLog.warn("Not signing a stored attachment the conversation owner did not upload", {
              fileRef: fileLogRef(part.gcsKey),
            });
            return part;
          }
          return {
            ...part,
            url: await signedUrlOrStored({
              gcsKey: part.gcsKey,
              getSignedUrl: (key) => fileStorageService.getSignedUrl(key),
              stored: part.url,
            }),
          };
        })
      );
      return {...plain, content};
    })
  );
};

/**
 * The answer as the conversation stores it, and the tool result the model sees this turn. An
 * accepted `files` answer has its files loaded and checked: the model sees them, and the stored
 * answer keeps only their metadata.
 */
const prepareAnswer = async ({
  answer,
  fileStorageService,
  kind,
  maxFileSizeBytes,
  userId,
}: {
  answer: AskResponse;
  fileStorageService: GptRouteOptions["fileStorageService"];
  kind: AskKind;
  maxFileSizeBytes: number;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<{answerOutput?: ToolResultPart["output"]; storedAnswer: AskResponse}> => {
  if (kind !== "files" || answer.action !== "accept") {
    return {storedAnswer: answer};
  }
  const files = await resolveAskFiles({
    fileStorageService,
    files: (answer.content as FilesAnswer).files,
    maxFileSizeBytes,
    userId,
  });
  return {answerOutput: askFilesModelOutput(files), storedAnswer: storedFilesAnswer(files)};
};

/**
 * Loads the history and prepares the turn's messages. A new prompt first cancels any pending
 * ask. An answer is checked and replays the paused turn with the answer appended; `runChatTurn`
 * resolves the pending ask once the turn's tools and system prompt are ready.
 */
const startTurn = async ({
  aiService,
  askAnswer,
  body,
  options,
  req,
  userId,
}: {
  aiService: AIService;
  askAnswer: AskAnswer | undefined;
  body: Record<string, unknown>;
  options: GptRouteOptions;
  req: express.Request;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<TurnStart> => {
  const {attachments, historyId, projectId, prompt} = body;
  const loaded = await loadLegacyTurnHistory({body, isAnswer: Boolean(askAnswer), userId});
  const isNewHistory = !historyId || loaded.isNew;

  if (askAnswer) {
    const history = loaded;
    const pending = history.pendingAsk;
    if (!pending || pending.toolCallId !== askAnswer.toolCallId) {
      throw staleAskError();
    }
    const maxFileSizeBytes = resolveMaxFileSizeBytes(options.asks);
    const fields = validateAskResponse({
      input: pending.input,
      kind: pending.kind,
      maxFileSizeBytes,
      response: askAnswer.response,
    });
    if (fields.length > 0) {
      throw invalidAskResponseError(fields);
    }
    const answer = askAnswer.response as AskResponse;
    const {approvalId, kind, promptIndex, responseMessages, toolCallId} = pending;
    const {answerOutput, storedAnswer} = await prepareAnswer({
      answer,
      fileStorageService: options.fileStorageService,
      kind,
      maxFileSizeBytes,
      userId,
    });
    // `minimize: false` keeps the empty objects the replayed messages need, such as `input: {}`.
    const storedPendingAsk = history.toObject({minimize: false, virtuals: false})
      .pendingAsk as GptHistoryPendingAsk;
    // Rows are only ever appended, and the paused turn's rows start at `promptIndex`, so these
    // rows are the same once the ask is resolved.
    const turnHistory = history.prompts.slice(0, promptIndex);
    const replayedMessages = completePausedTurn({
      answer: storedAnswer,
      approvalId,
      responseMessages,
      toolCallId,
    });
    const modelMessages = answerOutput
      ? completePausedTurn({
          answer: storedAnswer,
          answerOutput,
          approvalId,
          responseMessages,
          toolCallId,
        })
      : replayedMessages;
    return {
      answer: {
        pendingAsk: storedPendingAsk,
        result: storedAnswer,
        status: answer.action === "cancel" ? "cancelled" : "answered",
        toolCallId,
        toolName: askRowToolName(pending),
      },
      history,
      isNewHistory: false,
      logPrompt: JSON.stringify(storedAnswer),
      messages: [...aiService.buildMessages(turnHistory), ...modelMessages],
      promptIndex,
      replayedMessages,
      resolvedAsk: {action: answer.action, kind, toolCallId, ...approvalFieldsOf(pending)},
      rows: [],
      titlePrompt: lastUserText(turnHistory),
    };
  }

  if (Array.isArray(attachments) && attachments.length > 0) {
    await assertFileUploadsEnabled(req, options.fileUploadsEnabled);
  }
  const validAttachments = validateAttachments(attachments);
  const {history, resolvedAsk} = await cancelPendingAsk(loaded);

  // If history doesn't have a projectId yet but one was provided, associate it
  if (isNewHistory && projectId) {
    history.projectId = projectId as mongoose.Types.ObjectId;
  }

  const promptText = prompt as string;
  aiLog.debug("Processing attachments", {
    count: validAttachments.length,
  });
  const earlierPrompts = await resolveStoredAttachmentUrls(
    history.prompts,
    history.userId,
    options.fileStorageService
  );
  const {modelParts, storedParts} = await buildAttachmentParts({
    attachments: validAttachments,
    fileStorageService: options.fileStorageService,
    userId,
  });
  const hasAttachments = storedParts.length > 0;
  const userRow: GptHistoryPrompt = {
    text: promptText,
    type: "user",
    ...(hasAttachments ? {content: [{text: promptText, type: "text"}, ...storedParts]} : {}),
  };
  const modelUserRow: GptHistoryPrompt = hasAttachments
    ? {...userRow, content: [{text: promptText, type: "text"}, ...modelParts]}
    : userRow;

  aiLog.debug("Building messages", {
    attachmentCount: storedParts.length,
    historyLength: history.prompts.length + 1,
  });
  const messages = aiService.buildMessages([...earlierPrompts, modelUserRow]);
  aiLog.debug("Messages built", {messageCount: messages.length});
  return {
    history,
    isNewHistory,
    logPrompt: promptText,
    messages,
    replayedMessages: [],
    resolvedAsk,
    rows: [userRow],
    titlePrompt: promptText,
  };
};

const lastUserText = (prompts: GptHistoryPrompt[]): string =>
  prompts.findLast((prompt) => prompt.type === "user")?.text ?? "";

/**
 * The app-wide default system prompt for this request, trimmed. A failing function must not
 * break the turn, so it is logged and treated as unset.
 */
const resolveDefaultSystemPrompt = async ({
  options,
  req,
}: {
  options: GptRouteOptions;
  req: express.Request;
}): Promise<string | undefined> => {
  const {defaultSystemPrompt} = options;
  if (defaultSystemPrompt === undefined) {
    return undefined;
  }
  try {
    const value =
      typeof defaultSystemPrompt === "function"
        ? await defaultSystemPrompt({req})
        : defaultSystemPrompt;
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed || undefined;
  } catch (error) {
    logFailureRef({
      error,
      level: "warn",
      message: "Default system prompt skipped: resolving it failed",
    });
    return undefined;
  }
};

/** The route's default registry system prompt, or undefined when it cannot be loaded. */
export const loadRegistrySystemPrompt = async (
  options: GptRouteOptions
): Promise<PromptVersionRef | undefined> => {
  const registry = getObservabilityApp()?.promptRegistry;
  if (!options.systemPromptName || !registry) {
    return undefined;
  }
  try {
    return await registry.get({
      label: options.systemPromptLabel ?? "production",
      name: options.systemPromptName,
    });
  } catch (error) {
    logFailureRef({
      context: {
        promptName: logToken(options.systemPromptName),
      },
      error,
      level: "warn",
      message: "Registry system prompt skipped",
    });
    return undefined;
  }
};

/**
 * The request's system prompt with project context and the registry prompt prepended. The
 * app-wide default goes first, so it leads the system prompt.
 */
export const buildSystemPrompt = async ({
  history,
  options,
  projectId,
  req,
  registryPrompt,
  systemPrompt,
  userId,
}: {
  history: Pick<GptHistoryDocument, "projectId">;
  options: GptRouteOptions;
  projectId: unknown;
  req: express.Request;
  registryPrompt?: string;
  systemPrompt: unknown;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<string | undefined> => {
  const effectiveProjectId = projectId ?? history.projectId;
  let effectiveSystemPrompt = systemPrompt as string | undefined;
  if (effectiveProjectId) {
    try {
      const project = await getProjectModel().findById(effectiveProjectId);
      if (project && project.userId.toString() === userId?.toString()) {
        const parts: string[] = [];
        if (project.systemContext) {
          parts.push(project.systemContext);
        }
        if (project.memories.length > 0) {
          parts.push(
            `## Relevant Memories\n${project.memories.map((m) => `- ${m.text}`).join("\n")}`
          );
        }
        if (parts.length > 0) {
          const projectContext = parts.join("\n\n");
          effectiveSystemPrompt = effectiveSystemPrompt
            ? `${projectContext}\n\n${effectiveSystemPrompt}`
            : projectContext;
        }
      }
    } catch {
      // Project loading failure should not block the request
    }
  }

  if (registryPrompt) {
    effectiveSystemPrompt = effectiveSystemPrompt
      ? `${registryPrompt}\n\n${effectiveSystemPrompt}`
      : registryPrompt;
  }

  const defaultSystemPrompt = await resolveDefaultSystemPrompt({options, req});
  if (defaultSystemPrompt) {
    effectiveSystemPrompt = effectiveSystemPrompt
      ? `${defaultSystemPrompt}\n\n${effectiveSystemPrompt}`
      : defaultSystemPrompt;
  }
  return effectiveSystemPrompt;
};

/** Route, per-request, MCP, and built-in tools, plus the ask tools when asks are offered. */
const collectTools = async ({
  askKinds,
  builtInTools,
  options,
  req,
  supportsTools,
  surface,
}: {
  askKinds: AskKind[];
  builtInTools?: Record<string, Tool>;
  options: GptRouteOptions;
  req: express.Request;
  supportsTools: boolean;
  surface: AskSurface;
}): Promise<Record<string, Tool> | undefined> => {
  const {createRequestTools, mcpService, tools: routeTools} = options;
  const requestTools = createRequestTools ? createRequestTools(req) : undefined;
  if (
    !supportsTools ||
    (!routeTools && !requestTools && !mcpService && !builtInTools && askKinds.length === 0)
  ) {
    return undefined;
  }
  const allTools: Record<string, Tool> = {...(routeTools ?? {}), ...(requestTools ?? {})};
  if (mcpService) {
    try {
      const mcpTools = await mcpService.getTools();
      // An MCP server names its own tools, so it must not replace a host tool and drop that
      // tool's approval policy.
      for (const [name, mcpTool] of Object.entries(mcpTools)) {
        if (Object.hasOwn(allTools, name)) {
          aiLog.warn("Dropping an MCP tool whose name a host tool already uses", {
            tool: logToken(name),
          });
          continue;
        }
        allTools[name] = mcpTool;
      }
    } catch {
      // MCP tool discovery failure should not block the request
    }
  }
  // Built-in tools are part of a feature's contract, so a host tool of the same name gives way.
  for (const [name, builtInTool] of Object.entries(builtInTools ?? {})) {
    if (Object.hasOwn(allTools, name)) {
      aiLog.warn(`Replacing the host tool ${name} with the built-in ${name} tool`, {
        tool: logToken(name),
      });
    }
    allTools[name] = builtInTool;
  }
  // The same eligibility the durable engine and `GET /gpt/tools` use.
  const offered = eligibleChatTools(allTools, {areAsksOn: askKinds.length > 0, engine: "legacy"});
  if (askKinds.length === 0) {
    return offered;
  }
  return {...offered, ...createAskTools({kinds: askKinds, surface})};
};

export const resolveUiBlocks = (
  uiBlocks: GptRouteOptions["uiBlocks"]
): UiBlocksOptions | undefined => {
  if (!uiBlocks) {
    return undefined;
  }
  if (uiBlocks === true) {
    return {};
  }
  return uiBlocks;
};

/**
 * The system prompt plus the asks section, the blocks document section, and the compact line
 * when those options are on. With none of them, it is the request's system prompt unchanged.
 */
export const withTurnSystemPrompt = ({
  askKinds,
  blocksPrompt,
  surface,
  systemPrompt,
}: {
  askKinds: AskKind[];
  blocksPrompt?: string;
  surface: AskSurface;
  systemPrompt: string | undefined;
}): string | undefined => {
  const sections = [
    ...(askKinds.length > 0 ? [buildAsksSystemPrompt({kinds: askKinds, surface})] : []),
    ...(blocksPrompt ? [blocksPrompt] : []),
    ...(surface === "compact" ? [COMPACT_SURFACE_SYSTEM_PROMPT] : []),
  ];
  if (sections.length === 0) {
    return systemPrompt;
  }
  return [systemPrompt, ...sections].filter(Boolean).join("\n\n");
};

export interface BlockCallbackNames {
  checklistActions?: readonly string[];
  hostActions?: readonly string[];
  stepperActions?: readonly string[];
}

/** The blocks section of the system prompt, or undefined when `uiBlocks` is off. */
export const blocksPromptOf = (uiBlocks: UiBlocksOptions | undefined): string | undefined => {
  if (!uiBlocks) {
    return undefined;
  }
  const callbackNames = blockCallbackNames(uiBlocks);
  return uiBlocksSystemPrompt({
    allowHtml: uiBlocks.html === true,
    checklistActions: callbackNames.checklistActions,
    hostActions: callbackNames.hostActions ?? [],
    imageHosts: uiBlocks.imageHosts ?? [],
    richBlocks: uiBlocks.richBlocks !== false,
    stepperActions: callbackNames.stepperActions,
    svg: uiBlocks.svg === true,
  });
};

/**
 * The callback allowlists for validation and the prompt. Stepper and checklist callbacks must name
 * an action that handles that block. With no `hostActions`, callback names are not checked.
 */
export const blockCallbackNames = (uiBlocks: UiBlocksOptions | undefined): BlockCallbackNames => {
  if (uiBlocks?.hostActions === undefined) {
    return {};
  }
  const entries = Object.entries(uiBlocks.hostActions);
  const handling = (block: HostAction["handles"]): string[] =>
    entries.filter(([, action]) => action.handles === block).map(([name]) => name);
  return {
    checklistActions: handling("checklist"),
    hostActions: entries.map(([name]) => name),
    stepperActions: handling("stepper"),
  };
};

export const checkBlockDocument = (
  text: string,
  callbackNames: BlockCallbackNames,
  allowHtml: boolean,
  imageHosts?: readonly string[]
): {errors: BlockError[]; ok: boolean; warnings: BlockError[]} => {
  const parsed = parseBlocks(text);
  if (!parsed.ok) {
    return {errors: parsed.errors, ok: false, warnings: []};
  }
  const validated = validateBlocks(parsed.value, {
    ...(allowHtml ? {allowHtml: true} : {}),
    ...callbackNames,
    ...(imageHosts ? {imageHosts} : {}),
  });
  return {
    errors: validated.ok ? [] : validated.errors,
    ok: validated.ok,
    warnings: validated.warnings,
  };
};

export const storedBlockText = (text: string, errors: BlockError[]): string => {
  if (errors.length === 0) {
    return text;
  }
  const lines = errors.map((error) => `- ${error.path} ${error.code} ${error.message}`);
  return `${text}\n\nBlock validation errors:\n${lines.join("\n")}`;
};

/**
 * Asks the model to fix an invalid block document once. The repair sends the chat's reply, so it
 * runs under the chat's trace policy: `observability` carries the turn's sensitive flag and
 * session, and the repair's own trace is marked the same.
 */
export const repairBlockDocument = async ({
  aiService,
  errors,
  observability,
  text,
}: {
  aiService: AIService;
  errors: BlockError[];
  observability?: {sensitive?: boolean; sessionId?: string};
  text: string;
}): Promise<string | undefined> => {
  try {
    const errorLines = errors.map((error) => `- ${error.path} ${error.code} ${error.message}`);
    const repaired = await aiService.generateText({
      prompt: `Document:\n${text}\n\nErrors:\n${errorLines.join("\n")}`,
      ...(observability?.sensitive ? {sensitive: true} : {}),
      ...(observability?.sessionId ? {sessionId: observability.sessionId} : {}),
      systemPrompt: UI_BLOCKS_REPAIR_SYSTEM_PROMPT,
    });
    const trimmed = repaired.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch (error) {
    // A provider's error can quote the document it was sent, so a sensitive chat's is not logged.
    if (observability?.sensitive) {
      redactModelFailure({cause: error, label: "block repair"});
      return undefined;
    }
    logFailureRef({
      error,
      level: "warn",
      message: "Block document repair failed",
    });
    return undefined;
  }
};

/** What the turn needs to turn a host tool's approval request into an approval ask. */
interface ApprovalContext {
  asks: GptRouteOptions["asks"];
  surface: AskSurface;
  tools: Record<string, Tool>;
}

/**
 * Forwards the model stream to the sink and records what it sent in `record`, which stays valid
 * when the stream fails partway. Ask calls are collected, not forwarded: an invalid one goes back
 * to the model as a tool error, and a valid one pauses the turn. So is each approval request for
 * a host tool, as an approval ask; without `approvals` (asks are off) the tool just does not run.
 * The collected asks keep the order of their tool calls, so the first one the model made pauses
 * the turn. `deniedReasons` holds why each approval this turn resumes with was denied.
 */
const consumeStream = async ({
  abortSignal,
  approvals,
  askKinds,
  deniedReasons,
  holdAssistantText = false,
  isSensitive = false,
  onStreamStart,
  record,
  result,
  sink,
}: {
  /** Aborted when the user stops the turn; the abort is not reported as a stream error. */
  abortSignal?: AbortSignal;
  approvals?: ApprovalContext;
  askKinds: AskKind[];
  deniedReasons: Map<string, string | undefined>;
  /**
   * Record assistant text without sending it. The caller sends one document after id-fill,
   * repair, and sanitizing, so the client never paints a draft that those steps will change.
   */
  holdAssistantText?: boolean;
  /** A sensitive chat's stream error keeps no provider text: it is logged, stored and sent redacted. */
  isSensitive?: boolean;
  /** Saves the reply row once the model yields a part, after concurrent turns have loaded history. */
  onStreamStart?: () => Promise<void>;
  record: TurnRecord;
  result: ReturnType<typeof streamText>;
  sink: ChatTurnSink;
}): Promise<void> => {
  const {askCalls, generatedImages} = record;
  const callOrder = new Map<string, number>();
  const askOrder = new Map<string, number>();
  // Draft (thought) images are held back; the last one is sent only if no final image arrives.
  let lastThoughtImage: GeneratedImageFile | undefined;
  // Stream file parts and step content report the same images; emit each data URL once.
  const sendGeneratedImage = (file: GeneratedImageFile): void => {
    const url = `data:${file.mediaType};base64,${file.base64}`;
    if (generatedImages.some((img) => img.url === url)) {
      return;
    }
    generatedImages.push({mimeType: file.mediaType, url});
    sink.emit({image: {mimeType: file.mediaType, url}});
  };
  let partCount = 0;
  let hasStreamStarted = false;
  const startStream = async (): Promise<void> => {
    if (hasStreamStarted || !onStreamStart) {
      return;
    }
    hasStreamStarted = true;
    await onStreamStart();
  };
  // Buffer text per step so we can discard reasoning text when a tool call follows.
  // A block document in that step is kept only when the turn would otherwise have no text:
  // models often write the reply beside the tool call and then stop.
  let stepTextBuffer = "";
  let stepHasToolCall = false;
  let toolStepDocument = "";

  const publishStreamingText = (): void => {
    record.streamingText = record.fullResponse + (stepHasToolCall ? "" : stepTextBuffer);
  };

  const commitStepText = (): void => {
    const cleaned = cleanStepText(stepTextBuffer);
    if (!stepHasToolCall) {
      if (cleaned) {
        toolStepDocument = "";
        record.fullResponse += cleaned;
        if (!holdAssistantText) {
          record.textDelivered = true;
          sink.emit({text: cleaned});
        }
      }
      return;
    }
    if (cleaned && parseBlocks(cleaned).ok) {
      toolStepDocument = cleaned;
    }
  };

  for await (const part of result.fullStream as AsyncIterable<StreamPart>) {
    // The AI SDK emits `start` before it calls the model. Saving there would run before
    // a concurrent turn has loaded this history. The reply row waits for a model part.
    if (part.type !== "start") {
      await startStream();
    }
    partCount++;
    if (partCount <= 5 || part.type === "error" || part.type === "file") {
      aiLog.debug("Stream part", {
        partCount,
        type: logToken(part.type),
      });
    }

    // Track step boundaries to discard reasoning text from tool-call steps
    if (part.type === "start-step") {
      stepTextBuffer = "";
      stepHasToolCall = false;
      publishStreamingText();
      continue;
    }
    if (part.type === "finish-step") {
      commitStepText();
      stepTextBuffer = "";
      stepHasToolCall = false;
      publishStreamingText();
      continue;
    }

    if (part.type === "error") {
      if (abortSignal?.aborted) {
        continue;
      }
      const errMsg = isSensitive
        ? redactModelFailure({cause: part.error, label: "chat stream"}).error
        : part.error instanceof Error
          ? part.error.message
          : String(part.error ?? "Unknown stream error");
      if (!isSensitive) {
        logFailureRef({error: part.error, message: "AI stream error part"});
      }
      record.streamError = errMsg;
      sink.emit({error: errMsg});
      continue;
    }
    if (part.type === "file") {
      if (isGeneratedImageFile(part.file)) {
        if (isThoughtFile(part.providerMetadata)) {
          lastThoughtImage = part.file;
          aiLog.debug("Held back draft image from stream");
        } else {
          sendGeneratedImage(part.file);
          aiLog.debug("Sent inline image from stream");
        }
      }
      continue;
    }
    if (part.type === "text-delta") {
      const textChunk = (part.text ?? "") as string;
      if (textChunk) {
        stepTextBuffer += textChunk;
        publishStreamingText();
      }
    } else if (part.type === "tool-call") {
      stepHasToolCall = true;
      publishStreamingText();
      const toolName = part.toolName as string;
      const toolCallId = part.toolCallId as string;
      const order = callOrder.size;
      callOrder.set(toolCallId, order);
      const askKind = askKindFromToolName(toolName, askKinds);
      if (askKind) {
        if (part.invalid) {
          aiLog.debug("Model sent an invalid ask; it receives the errors as a tool error", {
            toolCallId: clientIdToken(toolCallId),
            toolName: logToken(toolName),
          });
        } else {
          askOrder.set(toolCallId, order);
          askCalls.push({...parseAsk({input: part.input, kind: askKind}), toolCallId});
        }
        continue;
      }
      sink.emit({toolCall: {args: part.input, toolCallId, toolName}});
      record.rows.push({
        args: part.input as Record<string, unknown>,
        text: `Tool call: ${toolName}`,
        toolCallId,
        toolName,
        type: "tool-call",
      });
    } else if (part.type === "tool-approval-request") {
      const approvalId = part.approvalId as string;
      const toolCall = part.toolCall as {input: unknown; toolCallId: string; toolName: string};
      if (!approvals) {
        aiLog.warn("A host tool needs approval, but asks are off, so it did not run", {
          toolName: logToken(toolCall.toolName),
        });
        continue;
      }
      askOrder.set(approvalId, callOrder.get(toolCall.toolCallId) ?? callOrder.size);
      askCalls.push({
        input: approvalAskInput({
          asks: approvals.asks,
          description: approvals.tools[toolCall.toolName]?.description,
          input: toolCall.input,
          surface: approvals.surface,
          toolName: toolCall.toolName,
        }),
        kind: "confirm",
        origin: "approval",
        toolCallId: approvalId,
        toolName: toolCall.toolName,
      });
    } else if (part.type === "tool-output-denied") {
      const toolName = part.toolName as string;
      const toolCallId = part.toolCallId as string;
      const reason = deniedReasons.get(toolCallId);
      const denied = {approved: false, ...(reason ? {reason} : {})};
      sink.emit({toolResult: {result: denied, toolCallId, toolName}});
      record.rows.push({
        result: denied,
        text: `Tool result: ${toolName}`,
        toolCallId,
        toolName,
        type: "tool-result",
      });
    } else if (part.type === "tool-result") {
      const toolResult = part.output as Record<string, unknown> | undefined;

      // If the tool result contains file data, send it as a separate file SSE event
      if (toolResult?.fileData && typeof toolResult.fileData === "string") {
        sink.emit({
          file: {
            filename: (toolResult.filename as string | undefined) ?? "document",
            mimeType: (toolResult.mimeType as string | undefined) ?? "application/octet-stream",
            url: toolResult.fileData,
          },
        });
        aiLog.debug("Sent generated file from tool result");
      }

      // Strip fileData from result before sending/storing to avoid bloating the SSE and DB
      const {fileData: _fileData, ...cleanResult} = toolResult ?? {};
      const toolName = part.toolName as string;
      const toolCallId = part.toolCallId as string;
      sink.emit({toolResult: {result: cleanResult, toolCallId, toolName}});
      record.rows.push({
        result: cleanResult as unknown,
        text: `Tool result: ${toolName}`,
        toolCallId,
        toolName,
        type: "tool-result",
      });
    }
  }

  await startStream();
  // Flush any remaining buffered text from the last step. A stopped stream ends without
  // `finish-step`, so the buffer is cleared here or the step's text would count twice.
  commitStepText();
  stepTextBuffer = "";
  publishStreamingText();
  if (record.fullResponse.trim() === "" && toolStepDocument) {
    record.fullResponse = toolStepDocument;
    record.streamingText = toolStepDocument;
    if (!holdAssistantText) {
      record.textDelivered = true;
      sink.emit({text: toolStepDocument});
    }
  }

  aiLog.debug("Stream completed", {fullResponseLength: record.fullResponse.length, partCount});
  askCalls.sort(
    (a, b) =>
      (askOrder.get(a.toolCallId) ?? askOrder.size) - (askOrder.get(b.toolCallId) ?? askOrder.size)
  );

  // Pick up generated images the stream did not report (e.g. from gemini-2.5-flash-image). Read
  // step content rather than `result.files`: only step content keeps the provider's thought flag.
  try {
    const steps = await result.steps;
    for (const step of steps ?? []) {
      for (const content of step.content as StreamPart[]) {
        if (content.type !== "file" || !isGeneratedImageFile(content.file)) {
          continue;
        }
        if (isThoughtFile(content.providerMetadata)) {
          lastThoughtImage = content.file;
        } else {
          sendGeneratedImage(content.file);
        }
      }
    }
    // A reply that only produced drafts still shows its last one rather than nothing.
    if (generatedImages.length === 0 && lastThoughtImage) {
      sendGeneratedImage(lastThoughtImage);
    }
    aiLog.debug("Sent generated images", {count: generatedImages.length});
  } catch (fileErr) {
    logFailureRef({
      error: fileErr,
      level: "debug",
      message: "No files in response",
    });
  }
};

/** The assistant's reply row, or none when the turn produced no text or images. */
const assistantRows = ({
  fullResponse,
  generatedImages,
  modelId,
}: {
  fullResponse: string;
  generatedImages: GeneratedImage[];
  modelId: string | undefined;
}): GptHistoryPrompt[] => {
  if (!fullResponse && generatedImages.length === 0) {
    return [];
  }
  const contentParts: MessageContentPart[] = generatedImages.map((img) => ({
    mimeType: img.mimeType,
    type: "image" as const,
    url: img.url,
    ...(img.gcsKey ? {gcsKey: img.gcsKey} : {}),
  }));
  return [
    {
      model: modelId,
      text: fullResponse,
      type: "assistant",
      ...(contentParts.length > 0 ? {content: contentParts} : {}),
    },
  ];
};

const askCallRow = (call: AskCall, status: GptHistoryAskStatus): GptHistoryPrompt => ({
  args: call.input,
  ask: {kind: call.kind, status, ...(call.origin ? {origin: call.origin} : {})},
  text: `Tool call: ${askRowToolName(call)}`,
  toolCallId: call.toolCallId,
  toolName: askRowToolName(call),
  type: "tool-call",
});

const droppedAskResultRow = (call: AskCall): GptHistoryPrompt => ({
  result: {action: "cancel", reason: ASK_CANCEL_REASONS.oneAskAtATime},
  text: `Tool result: ${askRowToolName(call)}`,
  toolCallId: call.toolCallId,
  toolName: askRowToolName(call),
  type: "tool-result",
});

const answeredAskMetadata = (resolvedAsk: ResolvedAsk | undefined): Record<string, unknown> =>
  resolvedAsk
    ? {
        ask: {
          action: resolvedAsk.action,
          kind: resolvedAsk.kind,
          phase: "answered",
          toolCallId: resolvedAsk.toolCallId,
          ...approvalFieldsOf(resolvedAsk),
        },
      }
    : {};

/**
 * One span per tool call of a turn's rows, each with its own result (paired by order, D40).
 *
 * @internal Exported for tests.
 */
export const toolSpansFromRows = ({
  rows,
  startTime,
}: {
  rows: GptHistoryPrompt[];
  startTime: number;
}): SpanRecord[] => {
  const resultOf = new Map<number, unknown>(
    [...pairToolParts(historyToolRefsOf(rows))].map(([result, call]) => [
      call,
      rows[result]?.result,
    ])
  );
  const endedAt = DateTime.now().toMillis();
  return rows
    .map((row, rowIndex) => ({row, rowIndex}))
    .filter(({row}) => row.type === "tool-call" && row.toolCallId && row.toolName)
    .map(({row, rowIndex}, index) => ({
      durationMs: 0,
      endedAt: DateTime.fromMillis(endedAt, {zone: "utc"}).toISO() ?? "",
      id: `${row.toolCallId}-${index}-span`,
      input: row.args,
      kind: "TOOL" as const,
      name: row.toolName as string,
      output: resultOf.get(rowIndex),
      startedAt: DateTime.fromMillis(startTime + index, {zone: "utc"}).toISO() ?? "",
      startOffsetMs: index,
      status: "ok" as const,
    }));
};

/**
 * Runs one chat turn: a new prompt, or the user's answer to the pending ask (`askResponse`).
 * `surface: "compact"` offers only the asks a small screen can show and asks for short replies.
 * Request errors throw an APIError before `sink.open()`; after that, failures are sent as an
 * `{error}` event. `/gpt/prompt` drives it with a server-sent events sink and the headless
 * `turn` action with `runBufferedChatTurn`.
 */
interface ChatTurnArgs {
  body: Record<string, unknown>;
  /**
   * Whether this request still holds its send's claim (D53, D57). A request that lost it (it
   * stalled and another instance took the send over) writes nothing more: it is asked before the
   * turn's first write, and that write is also conditional on no row carrying the request id (D86).
   */
  isClaimHeld?: () => Promise<boolean>;
  options: GptRouteOptions;
  req: express.Request;
  sink: ChatTurnSink;
}

/** A client's `x-request-id` that can name a reply (`streamId`), or undefined. */
export const legacyRequestIdOf = (req: express.Request): string | undefined => {
  const requestId = req.header("x-request-id");
  return requestId && /^[\w.:-]{1,128}$/.test(requestId) ? requestId : undefined;
};

/**
 * Runs one chat turn. The turn is registered as running as soon as it has its conversation, so a
 * Send now (`interrupt: true`) that arrives while it is still preparing stops it too.
 */

export const runChatTurn = async (args: ChatTurnArgs): Promise<void> => {
  const abortController = new AbortController();
  // A client that retries a send repeats its `x-request-id`; the reply carries it as its
  // `streamId`, so the repeat finds this reply instead of saving the prompt again.
  const streamId = legacyRequestIdOf(args.req) ?? randomUUID();
  let unregisterTurn: (() => void) | undefined;
  let registeredHistoryId: string | undefined;
  try {
    await runRegisteredTurn({
      ...args,
      abortController,
      onHistory: (historyId) => {
        if (registeredHistoryId === historyId) {
          return;
        }
        unregisterTurn?.();
        registeredHistoryId = historyId;
        unregisterTurn = registerRunningTurn({controller: abortController, historyId, streamId});
      },
      streamId,
    });
  } finally {
    unregisterTurn?.();
  }
};

const runRegisteredTurn = async ({
  abortController,
  body,
  isClaimHeld,
  onHistory,
  options,
  req,
  sink,
  streamId,
}: ChatTurnArgs & {
  abortController: AbortController;
  onHistory: (historyId: string) => void;
  streamId: string;
}): Promise<void> => {
  const {toolChoice, maxSteps} = options;
  const {model: requestModel, projectId, systemPrompt} = body;
  const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
  const promptName = typeof body.promptName === "string" ? body.promptName : undefined;
  const promptLabel = typeof body.promptLabel === "string" ? body.promptLabel : undefined;
  const isAdmin = (req.user as {admin?: boolean} | undefined)?.admin === true;
  if ((promptName || promptLabel) && !isAdmin) {
    throw chatError({status: 403, title: "Prompt registry selection requires admin access"});
  }
  const sessionId =
    (typeof body.sessionId === "string" ? body.sessionId : undefined) ??
    req.header("x-ai-session-id") ??
    undefined;
  const askKinds = resolveAskKinds(options.asks);
  const askAnswer = parseTurnBody({askKinds, body});
  const surface = parseSurface(body.surface);

  // Resolve AI service (per-request key takes priority, then configured service)
  aiLog.debug("Resolving AI service", {
    hasConfiguredService: !!options.aiService,
    hasCreateModelFn: !!options.createModelFn,
    hasPerRequestKey: !!req.headers["x-ai-api-key"],
  });
  const aiService = resolveAiService(req, options, requestModel as string | undefined);
  if (!aiService) {
    // Demo mode answers only a request the configured engine would accept (D7).
    await loadLegacyTurnHistory({body, isAnswer: Boolean(askAnswer), userId});
    aiLog.debug("No AI service available, sending demo response");
    sink.open();
    sink.emit({text: DEMO_RESPONSE});
    sink.emit({done: true});
    return;
  }

  // Image-output models (e.g. gemini-2.5-flash-image, Nano Banana) don't support tool calling
  const modelId = aiService.modelId;
  const supportsTools = !isImageOutputModel(modelId);
  // Resolved before the turn starts so an unknown `/name` is a 400 that saves nothing.
  const turnSkills = await resolveTurnSkills({
    isEnabled: options.skills === true,
    prompt: body.prompt,
    supportsTools,
    userId,
  });
  // Send now: stop the reply this conversation is still streaming, and wait until it has saved
  // its partial text, so this turn's history includes it and its rows land after it.
  if (body.interrupt === true) {
    await interruptRunningTurn({
      historyId: body.historyId,
      pollIntervalMs: options.streamResumePollIntervalMs,
      userId,
      waitMs: options.interruptWaitMs,
    });
  }
  // An existing conversation registers before setup (history load, attachment upload), so Send
  // now during setup stops this turn too. It registers after its own interrupt, which would
  // otherwise stop itself. A new conversation registers once it has an id.
  if (typeof body.historyId === "string" && /^[0-9a-fA-F]{24}$/.test(body.historyId)) {
    onHistory(body.historyId);
  }

  const turn = await startTurn({aiService, askAnswer, body, options, req, userId});
  onHistory(turn.history._id.toString());
  const {answer, isNewHistory, logPrompt, messages, replayedMessages, resolvedAsk, titlePrompt} =
    turn;
  let {history} = turn;
  // An admin-selected promptName replaces the system prompt, so the route default is skipped.
  const registryPrompt = promptName ? undefined : await loadRegistrySystemPrompt(options);
  let effectiveSystemPrompt = await buildSystemPrompt({
    history,
    options,
    projectId,
    registryPrompt: registryPrompt?.body,
    req,
    systemPrompt,
    userId,
  });
  if (turnSkills.systemPrompt) {
    effectiveSystemPrompt = effectiveSystemPrompt
      ? `${effectiveSystemPrompt}\n\n${turnSkills.systemPrompt}`
      : turnSkills.systemPrompt;
  }
  // Minted up front so the assistant row carries it and feedback on the reply can find the trace.
  const traceId = getObservabilityApp() ? createTraceId() : undefined;
  const resolvedObservability = await aiService.resolveGenerateObservability({
    promptLabel,
    promptName,
    sensitive: body.sensitive === true ? true : undefined,
    sessionId,
    systemPrompt: effectiveSystemPrompt,
    traceId,
  });
  const observability = registryPrompt
    ? {
        ...resolvedObservability,
        promptRef: registryPrompt,
        sensitive: resolvedObservability.sensitive || Boolean(registryPrompt.sensitive),
      }
    : resolvedObservability;
  effectiveSystemPrompt = observability.systemPrompt;

  const record: TurnRecord = {
    askCalls: [],
    fullResponse: "",
    generatedImages: [],
    hasOutput: false,
    rows: [...turn.rows],
    streamingText: "",
    textDelivered: false,
  };
  const outputSink: ChatTurnSink = {
    emit: (event) => {
      if (!("error" in event)) {
        record.hasOutput = true;
      }
      sink.emit(event);
    },
    open: sink.open,
  };
  const generateImageTool = supportsTools
    ? createGenerateImageTool({
        fileStorageService: options.fileStorageService,
        imageGeneration: options.imageGeneration,
        onImage: ({displayUrl, ...image}) => {
          record.generatedImages.push(image);
          outputSink.emit({image: {mimeType: image.mimeType, url: displayUrl}});
        },
        req,
        userId,
      })
    : undefined;
  const builtInTools = generateImageTool
    ? {...turnSkills.tools, [GENERATE_IMAGE_TOOL_NAME]: generateImageTool}
    : turnSkills.tools;

  const offeredAskKinds = supportsTools ? askKindsForSurface({kinds: askKinds, surface}) : [];
  const allTools = await collectTools({
    askKinds: offeredAskKinds,
    builtInTools,
    options,
    req,
    supportsTools,
    surface,
  });
  const uiBlocks = resolveUiBlocks(options.uiBlocks);
  const callbackNames = blockCallbackNames(uiBlocks);
  const system = withTurnSystemPrompt({
    askKinds: offeredAskKinds,
    blocksPrompt: uiBlocks
      ? uiBlocksSystemPrompt({
          allowHtml: uiBlocks.html === true,
          checklistActions: callbackNames.checklistActions,
          hostActions: callbackNames.hostActions ?? [],
          imageHosts: uiBlocks.imageHosts ?? [],
          richBlocks: uiBlocks.richBlocks !== false,
          stepperActions: callbackNames.stepperActions,
          svg: uiBlocks.svg === true,
        })
      : undefined,
    surface,
    systemPrompt: effectiveSystemPrompt,
  });

  // Rows saved after the answer mean the turn moved on, so a failure keeps the answer.
  let answeredRowCount = 0;
  const startTime = DateTime.now().toMillis();
  /** Stops a request whose send another instance took over, before it writes anything. */
  const assertClaimHeld = async (): Promise<void> => {
    if (isClaimHeld && !(await isClaimHeld())) {
      throw supersededSendError();
    }
  };
  if (answer) {
    await assertClaimHeld();
    const resolved = await resolvePendingAsk({history, ...answer});
    if (!resolved) {
      throw staleAskError();
    }
    history = resolved;
    answeredRowCount = resolved.prompts.length;
  }

  let isSaved = false;
  let historyIsNew = isNewHistory;
  const claimedRequestId = legacyRequestIdOf(req);
  const saveRows = async (rows: GptHistoryPrompt[]): Promise<number> => {
    // The turn's first save is the one a stale claim holder could repeat: it checks the claim and
    // appends only while no row carries the send's request id. Later saves follow this turn's own
    // reply row, so they keep their filters.
    const isFirstSave = !isSaved;
    if (isFirstSave) {
      await assertClaimHeld();
    }
    const saved = await appendTurnRows({
      history,
      isNewHistory: historyIsNew,
      projectId,
      rows,
      ...(isFirstSave && claimedRequestId ? {unlessStreamId: streamId} : {}),
    });
    history = saved.history;
    historyIsNew = false;
    isSaved = true;
    return saved.firstRowIndex;
  };
  /** Whether another turn has written to this conversation since this turn loaded it. */
  const hasLaterRows = async (): Promise<boolean> => {
    if (historyIsNew) {
      return false;
    }
    const stored = await GptHistory.findById(history._id).select({prompts: 1}).lean();
    return (stored?.prompts.length ?? 0) > history.prompts.length;
  };
  // An ask whose call row is saved pending but that is not yet the conversation's pending ask.
  let unclaimedAsk: AskCall | undefined;
  let pausedPromptIndex = turn.promptIndex;
  let persistTimer: ReturnType<typeof setInterval> | undefined;
  let persistQueue: Promise<void> = Promise.resolve();
  const stopPersisting = async (): Promise<void> => {
    if (persistTimer !== undefined) {
      clearInterval(persistTimer);
      persistTimer = undefined;
    }
    await persistQueue;
  };
  /**
   * Removes the reply row while it is still streaming. Returns false when another request already
   * saved it as interrupted: then this turn's late rows are dropped, not appended after its turn.
   */
  const removeStreamingPlaceholder = async (): Promise<boolean> => {
    const removed = await GptHistory.updateOne(
      onLegacyEngine({_id: history._id, prompts: {$elemMatch: {status: "streaming", streamId}}}),
      {$pull: {prompts: {streamId}}}
    );
    return removed.modifiedCount > 0;
  };
  // The reply row while it streams and no one has asked to stop it. Writes that finish the reply
  // filter on this, so a stop requested at any point before they land wins over completion.
  const openReply = (): {
    _id: mongoose.Types.ObjectId;
    conversationId: null;
    prompts: {$elemMatch: {interruptRequested: {$ne: true}; status: "streaming"; streamId: string}};
  } =>
    onLegacyEngine({
      _id: history._id,
      prompts: {$elemMatch: {interruptRequested: {$ne: true}, status: "streaming", streamId}},
    });
  const isInterruptPending = async (): Promise<boolean> =>
    (await GptHistory.exists({
      _id: history._id,
      prompts: {$elemMatch: {interruptRequested: true, status: "streaming", streamId}},
    })) !== null;

  // Open before the model runs so a failure that yields no part is still an SSE error.
  // The reply row is saved on the first part, after concurrent turns have loaded this history.
  sink.open();
  let lastPersistedText = "";
  let isTickInFlight = false;
  let lastPersistedAt = DateTime.now();
  const persistIntervalMs = options.streamPersistIntervalMs ?? DEFAULT_STREAM_PERSIST_INTERVAL_MS;
  const beginStreaming = async (): Promise<void> => {
    // Stopped before the model's first part: the interrupted ending saves this turn's rows, after
    // checking that the turn that stopped it has not written first.
    if (abortController.signal.aborted) {
      return;
    }
    const earlyRows = await saveRows([
      ...record.rows,
      {
        model: aiService.modelId,
        status: "streaming",
        streamId,
        text: "",
        ...(traceId ? {traceId} : {}),
        type: "assistant",
      },
    ]);
    if (pausedPromptIndex === undefined) {
      pausedPromptIndex = earlyRows + 1;
    }
    record.rows = [];
    const sentRequestId = req.header("x-request-id");
    sink.emit({
      historyId: history._id.toString(),
      ...(sentRequestId ? {requestId: sentRequestId} : {}),
      started: true,
      streamId,
    });
    persistTimer = setInterval(() => {
      // A slow database must not pile up ticks: skip this one while the last is still running.
      if (isTickInFlight) {
        return;
      }
      const text = record.streamingText;
      const isHeartbeatDue = DateTime.now().diff(lastPersistedAt).toMillis() >= STREAM_HEARTBEAT_MS;
      const shouldWrite = text !== lastPersistedText || isHeartbeatDue;
      if (shouldWrite) {
        lastPersistedText = text;
        lastPersistedAt = DateTime.now();
      }
      // Every tick also checks for an interrupt from another instance, even while a tool runs and
      // no text arrives. A reply that is no longer open (flagged, or saved elsewhere) stops this
      // turn, and its stored text is left alone.
      isTickInFlight = true;
      persistQueue = persistQueue
        .then(async () => {
          if (abortController.signal.aborted) {
            return;
          }
          const isOpen = shouldWrite
            ? (
                await GptHistory.updateOne(openReply(), {
                  $set: {"prompts.$.text": text, updated: DateTime.now().toJSDate()},
                })
              ).matchedCount > 0
            : (await GptHistory.exists(openReply())) !== null;
          if (!isOpen) {
            aiLog.debug("Stopping a turn whose reply was interrupted", {
              historyId: logToken(history._id.toString()),
              streamId: clientIdToken(streamId),
            });
            abortController.abort();
          }
        })
        .catch((persistErr: unknown) => {
          logFailureRef({
            error: persistErr,
            level: "warn",
            message: "Failed to persist partial GPT response",
          });
        })
        .finally(() => {
          isTickInFlight = false;
        });
    }, persistIntervalMs);
  };

  /**
   * Ends a failed turn with `{error}` then `{done}`. An answer's turn that failed before the
   * client saw any output puts the ask back, so the user can answer again.
   */
  const endFailedTurn = async ({
    errorMessage,
    isErrorSent,
  }: {
    errorMessage: string;
    isErrorSent: boolean;
  }): Promise<void> => {
    await stopPersisting();
    // A request whose send another instance took over before this turn saved anything writes
    // nothing and ends as superseded, not as a failure of the send the other request answers
    // (D86). A claim that cannot be read is checked again by the first save.
    if (!isSaved) {
      try {
        await assertClaimHeld();
      } catch (claimError) {
        if (isSupersededSendError(claimError)) {
          throw claimError;
        }
      }
    }
    // The streaming placeholder is not part of the answer. Remove it before putting the ask
    // back, which only applies while the row count is still what the answer stored. A turn that
    // saved nothing has no placeholder: a row with its stream id is another request's (D86).
    if (isSaved && !record.hasOutput && record.streamingText === "" && record.rows.length === 0) {
      try {
        await removeStreamingPlaceholder();
      } catch (saveErr) {
        logFailureRef({
          context: {
            historyId: logToken(history._id.toString()),
          },
          error: saveErr,
          message: "Failed to remove a streaming placeholder",
        });
      }
    }
    const isAskRestored =
      answer && !record.hasOutput
        ? await restorePendingAsk({answer, history, rowCount: answeredRowCount})
        : false;
    const metadata = isAskRestored ? {} : answeredAskMetadata(resolvedAsk);
    try {
      await AIRequest.logRequest({
        aiModel: modelId ?? "unknown",
        error: errorMessage,
        prompt: logPrompt,
        requestType: "general",
        responseTime: DateTime.now().toMillis() - startTime,
        userId: userId ?? undefined,
        ...(Object.keys(metadata).length > 0 ? {metadata} : {}),
      });
    } catch (logErr) {
      logFailureRef({
        error: logErr,
        level: "warn",
        message: "Failed to log AIRequest error",
      });
    }

    if (!isErrorSent) {
      sink.emit({error: errorMessage});
    }
    if (unclaimedAsk) {
      await cancelUnclaimedAsk({ask: unclaimedAsk, history});
    }

    // Keep what the user saw before the failure. Asks are dropped: the turn cannot pause on them.
    try {
      if (isSaved) {
        const partial = record.streamingText;
        // Images the tool already sent stay with the reply, as the client showed them.
        const [imageRow] = assistantRows({
          fullResponse: "",
          generatedImages: record.generatedImages,
          modelId: aiService.modelId,
        });
        let isReplyOpen: boolean;
        if (partial || imageRow?.content) {
          const updated = await GptHistory.updateOne(
            onLegacyEngine({
              _id: history._id,
              prompts: {$elemMatch: {status: "streaming", streamId}},
            }),
            {
              $set: {
                "prompts.$.status": "error",
                "prompts.$.text": partial,
                ...(imageRow?.content ? {"prompts.$.content": imageRow.content} : {}),
                updated: DateTime.now().toJSDate(),
              },
            }
          );
          isReplyOpen = updated.modifiedCount > 0;
        } else {
          isReplyOpen = await removeStreamingPlaceholder();
        }
        if (isReplyOpen && record.rows.length > 0) {
          await saveRows(record.rows);
          record.rows = [];
        }
      } else if (!isAskRestored) {
        await saveRows([
          ...record.rows,
          ...assistantRows({
            fullResponse: record.fullResponse,
            generatedImages: record.generatedImages,
            modelId: aiService.modelId,
          }),
        ]);
      }
    } catch (saveErr) {
      // A claim lost after the check above is another request's send: nothing failed to save.
      if (!isSupersededSendError(saveErr)) {
        logFailureRef({
          context: {
            historyId: logToken(history._id.toString()),
          },
          error: saveErr,
          message: "Failed to save a failed turn's rows",
        });
      }
    }
    sink.emit({
      done: true,
      ...(isSaved || !isNewHistory ? {historyId: history._id.toString()} : {}),
      ...(history.title ? {title: history.title} : {}),
      ...(isAskRestored && answer ? {pendingAsk: {toolCallId: answer.toolCallId}} : {}),
    });
  };

  /**
   * Ends a turn the user stopped: the reply keeps the text streamed so far as `interrupted`, each
   * tool call left without a result gets a cancelled one, and the stream ends `{interrupted}`,
   * `{done}`. Asks the turn collected are dropped: it cannot pause on them.
   */
  const endInterruptedTurn = async (): Promise<void> => {
    await stopPersisting();
    const partial = record.streamingText;
    const cancelledResults = interruptedResultsFor(record.rows);
    const toolRows = [...record.rows, ...cancelledResults];
    record.rows = [];
    const reply: GptHistoryPrompt = {
      model: aiService.modelId,
      status: "interrupted",
      streamId,
      text: partial,
      ...(traceId ? {traceId} : {}),
      type: "assistant",
    };
    try {
      if (!isSaved) {
        // Stopped before it saved anything (still in setup). When the interrupting turn stopped
        // waiting and already wrote, these rows would land after it, so they are dropped.
        if (await hasLaterRows()) {
          aiLog.warn("Dropping a stopped GPT turn that a later turn already followed", {
            historyId: logToken(history._id.toString()),
            streamId: clientIdToken(streamId),
          });
        } else {
          await saveRows([...toolRows, reply]);
        }
      } else if (toolRows.length === 0) {
        await GptHistory.updateOne(
          onLegacyEngine({
            _id: history._id,
            prompts: {$elemMatch: {status: "streaming", streamId}},
          }),
          {
            $set: {
              "prompts.$.status": "interrupted",
              "prompts.$.text": partial,
              updated: DateTime.now().toJSDate(),
            },
          }
        );
      } else {
        // Tool rows go before the reply, as on a finished turn. A reply another request already
        // saved as interrupted (this turn took too long to stop) keeps the rows it saved.
        if (await removeStreamingPlaceholder()) {
          await saveRows([...toolRows, reply]);
        }
      }
    } catch (saveErr) {
      logFailureRef({
        context: {
          historyId: logToken(history._id.toString()),
        },
        error: saveErr,
        message: "Failed to save an interrupted turn's rows",
      });
    }
    try {
      await aiService.recordGenerate({
        childSpans: toolSpansFromRows({rows: toolRows, startTime}),
        metadata: {...answeredAskMetadata(resolvedAsk), interrupted: true},
        observability,
        prompt: logPrompt,
        requestType: "general",
        response: partial || undefined,
        responseTime: DateTime.now().toMillis() - startTime,
        startTime,
        userId: userId ?? undefined,
      });
    } catch (logErr) {
      logFailureRef({
        error: logErr,
        level: "warn",
        message: "Failed to log an interrupted AIRequest",
      });
    }
    sink.emit({interrupted: true});
    sink.emit({
      done: true,
      historyId: history._id.toString(),
      ...(history.title ? {title: history.title} : {}),
    });
  };

  try {
    if (resolvedAsk) {
      sink.emit({askResolved: {action: resolvedAsk.action, toolCallId: resolvedAsk.toolCallId}});
    }
    aiLog.debug("Starting streamText", {model: modelLogToken(modelId), supportsTools});
    const result = streamText({
      abortSignal: abortController.signal,
      messages,
      model: aiService.model,
      // consumeStream reads the error from fullStream and redacts it for a sensitive chat.
      onError: streamErrorReadByCaller,
      providerOptions: supportsTools ? undefined : IMAGE_OUTPUT_PROVIDER_OPTIONS,
      stopWhen: allTools ? stepCountIs(maxSteps ?? 5) : stepCountIs(1),
      system: system ?? undefined,
      temperature: aiService.defaultTemperature,
      toolChoice: allTools ? (toolChoice ?? "auto") : undefined,
      tools: allTools,
    });

    await consumeStream({
      abortSignal: abortController.signal,
      approvals:
        askKinds.length > 0 && allTools
          ? {asks: options.asks, surface, tools: allTools}
          : undefined,
      askKinds: offeredAskKinds,
      deniedReasons: deniedApprovalReasons(messages),
      holdAssistantText: uiBlocks !== undefined,
      isSensitive: observability.sensitive,
      onStreamStart: beginStreaming,
      record,
      result,
      sink: outputSink,
    });
    if (abortController.signal.aborted) {
      await endInterruptedTurn();
      return;
    }
    if (answer && !record.hasOutput && record.streamError !== undefined) {
      await endFailedTurn({errorMessage: record.streamError, isErrorSent: true});
      return;
    }
    const {askCalls, generatedImages} = record;
    let {fullResponse} = record;
    const streamedResponse = fullResponse;
    const allowHtml = uiBlocks?.html === true;
    const imageHosts = uiBlocks?.imageHosts;
    if (uiBlocks && fullResponse.trim() !== "") {
      const filled = fillMissingActionIds(fullResponse);
      if (filled !== undefined) {
        fullResponse = filled;
      }
    }
    let blocksCheck =
      uiBlocks && fullResponse.trim() !== ""
        ? checkBlockDocument(fullResponse, callbackNames, allowHtml, imageHosts)
        : undefined;
    let repaired = false;
    if (blocksCheck && !blocksCheck.ok && uiBlocks?.repair === true) {
      const next = await repairBlockDocument({
        aiService,
        errors: blocksCheck.errors,
        observability: {sensitive: observability.sensitive, sessionId: observability.sessionId},
        text: fullResponse,
      });
      if (next !== undefined) {
        fullResponse = next;
        repaired = true;
        blocksCheck = checkBlockDocument(fullResponse, callbackNames, allowHtml, imageHosts);
      }
    }
    if (allowHtml && blocksCheck?.ok) {
      const sanitized = sanitizeBlocksText(fullResponse);
      if (sanitized.changed) {
        fullResponse = sanitized.text;
        blocksCheck = checkBlockDocument(fullResponse, callbackNames, allowHtml, imageHosts);
      }
    }
    const storedResponse =
      blocksCheck && !blocksCheck.ok
        ? storedBlockText(fullResponse, blocksCheck.errors)
        : fullResponse;

    // Send the document the client should paint before `{ask}`. With uiBlocks the stream held
    // the draft, so this is the first `{text}` and it already includes id-fill, repair, and
    // sanitizing. A draft that was already sent is replaced instead.
    if (fullResponse.trim() !== "") {
      if (record.textDelivered) {
        if (fullResponse !== streamedResponse) {
          outputSink.emit({replace: "text", text: fullResponse});
        }
      } else if (uiBlocks) {
        outputSink.emit({text: fullResponse});
        record.textDelivered = true;
      }
    }

    // The first ask in the step pauses the turn. Any other ask the model made in that step is
    // cancelled now; any other approval is denied when the turn resumes, so its tool never runs.
    const [asked, ...otherAsks] = askCalls;
    const droppedAsks = otherAsks.filter((call) => call.origin !== "approval");
    const ask = asked ? {...asked, simple: toSimpleCard(asked)} : undefined;
    await stopPersisting();
    const finalRows = [
      ...record.rows,
      ...assistantRows({
        fullResponse: storedResponse,
        generatedImages,
        modelId: aiService.modelId,
      }).map((row) => ({
        ...row,
        status: "complete" as const,
        streamId,
        ...(traceId && row.type === "assistant" ? {traceId} : {}),
      })),
      ...(ask
        ? [
            askCallRow(ask, "pending"),
            ...droppedAsks.map((call) => askCallRow(call, "cancelled")),
            ...droppedAsks.map(droppedAskResultRow),
          ]
        : []),
    ];
    // A text reply replaces the placeholder in place, so a concurrent turn cannot land between
    // the user message and this reply. Tool and ask rows are appended after the placeholder goes.
    const [onlyRow] = finalRows;
    const replacesPlaceholder =
      finalRows.length === 1 && onlyRow?.type === "assistant" && onlyRow.streamId === streamId;
    let isReplyOpen: boolean;
    if (replacesPlaceholder) {
      const completed = await GptHistory.updateOne(openReply(), {
        $set: {
          "prompts.$.model": onlyRow.model,
          "prompts.$.status": "complete",
          "prompts.$.text": onlyRow.text,
          ...(onlyRow.content ? {"prompts.$.content": onlyRow.content} : {}),
          updated: DateTime.now().toJSDate(),
        },
      });
      isReplyOpen = completed.modifiedCount > 0;
    } else {
      const removed = await GptHistory.updateOne(openReply(), {$pull: {prompts: {streamId}}});
      isReplyOpen = removed.modifiedCount > 0;
      if (isReplyOpen && finalRows.length > 0) {
        await saveRows(finalRows);
      }
    }
    // Send now landed after the model finished but before the reply was saved: the user asked to
    // stop it, so it is saved as interrupted rather than complete.
    if (!isReplyOpen && (await isInterruptPending())) {
      await endInterruptedTurn();
      return;
    }
    unclaimedAsk = ask;
    const isPaused = ask
      ? await claimPendingAsk({
          ask,
          history,
          // A prompt turn's history ends with its own user message, the first row it appended.
          promptIndex: pausedPromptIndex ?? 1,
          responseMessages: toStoredMessages([
            ...replayedMessages,
            ...(await result.response).messages,
          ]),
        })
      : false;
    unclaimedAsk = undefined;
    const pausedAsk = isPaused ? ask : undefined;
    if (ask && !pausedAsk) {
      aiLog.warn("Cancelled an ask because another turn's ask is already pending", {
        historyId: logToken(history._id.toString()),
        toolCallId: clientIdToken(ask.toolCallId),
      });
    }
    if (pausedAsk) {
      sink.emit({ask: pausedAsk, historyId: history._id.toString()});
    }

    const metadata = {
      ...answeredAskMetadata(resolvedAsk),
      ...(pausedAsk
        ? {
            [resolvedAsk ? "nextAsk" : "ask"]: {
              kind: pausedAsk.kind,
              phase: "asked",
              toolCallId: pausedAsk.toolCallId,
              ...approvalFieldsOf(pausedAsk),
            },
          }
        : {}),
      ...(blocksCheck
        ? {
            uiBlocks: {
              errorCodes: blocksCheck.errors.map((error) => error.code),
              ok: blocksCheck.ok,
              repaired,
              warningCodes: blocksCheck.warnings.map((error) => error.code),
            },
          }
        : {}),
    };
    try {
      await aiService.recordGenerate({
        childSpans: toolSpansFromRows({rows: record.rows, startTime}),
        metadata,
        observability,
        prompt: logPrompt,
        requestType: "general",
        response: storedResponse,
        responseTime: DateTime.now().toMillis() - startTime,
        startTime,
        userId: userId ?? undefined,
      });
    } catch (logErr) {
      logFailureRef({
        error: logErr,
        level: "warn",
        message: "Failed to log AIRequest",
      });
    }

    // Generate a title for new conversations using a cheap model call
    let title = history.title;
    if (!title && fullResponse) {
      const perRequestApiKey = req.headers["x-ai-api-key"] as string | undefined;
      const generatedTitle = await generateTitle(
        titlePrompt,
        fullResponse,
        aiService,
        options,
        perRequestApiKey,
        {sensitive: observability.sensitive}
      );
      if (generatedTitle) {
        title = await saveTitle({history, title: generatedTitle});
      }
    }

    aiLog.debug("Sending done event", {
      fullResponseLength: fullResponse.length,
      historyId: logToken(history._id.toString()),
    });
    if (blocksCheck) {
      sink.emit({blocks: blocksCheck});
    }
    sink.emit({
      done: true,
      historyId: history._id.toString(),
      ...(title ? {title} : {}),
      ...(pausedAsk ? {pendingAsk: {toolCallId: pausedAsk.toolCallId}} : {}),
    });
  } catch (error) {
    // Another request answers this send: stop the model and tools and write nothing, not even a
    // failed turn's rows; the route sends the 409 (D86).
    if (isSupersededSendError(error)) {
      abortController.abort();
      await stopPersisting();
      throw error;
    }
    if (abortController.signal.aborted) {
      await endInterruptedTurn();
      return;
    }
    // A sensitive chat's provider error can quote the conversation: it is redacted everywhere.
    const redacted = observability.sensitive
      ? redactModelFailure({
          cause: error,
          context: {historyId: logToken(history._id.toString())},
          label: "chat turn",
        })
      : undefined;
    const errorMessage = redacted
      ? redacted.error
      : error instanceof Error
        ? error.message
        : String(error);
    if (!redacted) {
      logFailureRef({
        context: {historyId: logToken(history._id.toString())},
        error,
        message: "Error in GPT stream",
      });
    }
    try {
      await aiService.recordGenerate({
        childSpans: toolSpansFromRows({rows: record.rows, startTime}),
        error: errorMessage,
        observability,
        prompt: logPrompt,
        requestType: "general",
        response: record.fullResponse || undefined,
        responseTime: DateTime.now().toMillis() - startTime,
        startTime,
        userId: userId ?? undefined,
      });
    } catch (logError) {
      logFailureRef({
        error: logError,
        level: "warn",
        message: "Failed to log AIRequest error",
      });
    }
    await endFailedTurn({
      errorMessage: redacted
        ? redacted.error
        : error instanceof Error
          ? error.message
          : "Unknown error",
      isErrorSent: false,
    });
  }
};

interface BufferedTurn {
  ask?: ChatTurnAskEvent["ask"];
  done?: ChatTurnDoneEvent;
  errors: string[];
  texts: string[];
}

/**
 * Runs `run` against a sink that buffers the turn's frames, and returns them as one JSON result.
 * Both engines share it, so the headless turn answers the same on either.
 */
export const collectBufferedTurn = async ({
  fallbackHistoryId,
  run,
}: {
  fallbackHistoryId: string;
  run: (sink: ChatTurnSink) => Promise<void>;
}): Promise<TurnResult> => {
  const turn: BufferedTurn = {errors: [], texts: []};
  await run({
    emit: (event) => {
      if ("replace" in event && event.replace === "text") {
        turn.texts = [event.text];
      } else if ("text" in event) {
        turn.texts.push(event.text);
      } else if ("error" in event) {
        turn.errors.push(event.error);
      } else if ("ask" in event) {
        turn.ask = event.ask;
      } else if ("done" in event) {
        turn.done = event;
      }
    },
    open: () => {},
  });
  const {done, errors, texts} = turn;
  const historyId = done?.historyId ?? fallbackHistoryId;
  // A failed answer's turn puts its ask back without streaming it again.
  const ask =
    turn.ask ?? (done?.pendingAsk ? (await GptHistory.findById(historyId))?.pendingAsk : undefined);
  return {
    ...(errors.length > 0 ? {error: errors.join("\n")} : {}),
    historyId,
    ...(ask
      ? {
          pendingAsk: {
            kind: ask.kind,
            simple: ask.simple,
            // The turn that asked, so a follow-up answer names it and cannot reach a later ask.
            ...askIdentityFrame(
              askIdentityOf({historyId, toolCallId: ask.toolCallId, turnTaskId: ask.turnTaskId})
            ),
          },
        }
      : {}),
    text: texts.join(""),
    ...(done?.title ? {title: done.title} : {}),
  };
};

/**
 * Runs a turn to completion and returns it as one JSON result, for clients that do not read
 * server-sent events. Nothing is written to the response while the turn runs, so a client that
 * disconnects does not stop it: the turn still finishes and saves. Scripts that need a real turn
 * without HTTP (such as a model smoke test) call it with the `req.user` and headers a route would
 * pass, so the system prompt, tools, and block checks are the ones chat uses.
 */
export const runBufferedChatTurn = async ({
  body,
  options,
  req,
}: {
  body: Record<string, unknown> & {historyId: string};
  options: GptRouteOptions;
  req: express.Request;
}): Promise<TurnResult> =>
  collectBufferedTurn({
    fallbackHistoryId: body.historyId,
    run: (sink) => runChatTurn({body, options, req, sink}),
  });
