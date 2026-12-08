import {randomUUID} from "node:crypto";
import {APIError, isAPIError} from "@terreno/api";
import {
  type AskKind,
  type AskResponse,
  type AskSurface,
  askKindsForSurface,
  type BlockError,
} from "@terreno/blocks";
import type express from "express";
import {Duration} from "luxon";
import mongoose from "mongoose";

import {HARNESS_ERRORS} from "../harness/errors";
import type {HarnessConversationHandle} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {migrateGptHistory} from "../migrations/gptHistoryToHarness";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions, UiBlocksOptions} from "../types";
import {
  GPT_CHAT_AGENT_NAME,
  HARNESS_EVENT_TYPES,
  type HarnessFilePart,
  type HarnessPromptRef,
  type HarnessTraceOptions,
  type HarnessTurnSettings,
} from "../types/harness";
import type {AIService} from "./aiService";
import {rememberTransientAskFiles, resolveAskFiles, storedFilesAnswer} from "./askFiles";
import {resolveAskKinds, resolveMaxFileSizeBytes} from "./asks";
import {
  type AskAnswer,
  type BlockCallbackNames,
  blockCallbackNames,
  blocksPromptOf,
  buildAttachmentParts,
  buildSystemPrompt,
  type ChatTurnEvent,
  type ChatTurnSink,
  checkBlockDocument,
  DEMO_RESPONSE,
  generateTitle,
  isDuplicateKeyError,
  loadHistory,
  loadRegistrySystemPrompt,
  parseAskAnswer,
  parseSurface,
  repairBlockDocument,
  resolveAiService,
  resolveUiBlocks,
  saveTitle,
  staleAskError,
  storedBlockText,
  validateAttachments,
  withTurnSystemPrompt,
} from "./chatTurn";
import type {ConversationCredentials} from "./conversationCredentials";
import {assertFileUploadsEnabled} from "./fileUploadsGate";
import {fillMissingActionIds} from "./fillActionIds";
import {CHAT_VIEW_HEADER, createViewTracker} from "./gptViewState";
import {
  askOfPendingCall,
  assertValidAnswer,
  cancelResultOf,
  clearPendingAsk,
  clearStalePendingAsk,
  type HarnessAsk,
  loadPendingCall,
  toolResultOfAnswer,
  writePendingAsk,
} from "./harnessChatAsks";
import {interruptConversation, submitOrQueue} from "./harnessChatControl";
import {sanitizeBlocksText} from "./sanitizeHtml";

export {GPT_CHAT_AGENT_NAME};

const EVENT_POLL_INTERVAL = Duration.fromObject({milliseconds: 40});
const EVENT_PAGE_SIZE = 200;

const sleep = (duration: Duration): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, duration.toMillis());
  });

export interface TurnEventPayload {
  args?: unknown;
  outcome?: {error?: string; result?: {finishReason?: string; value?: unknown}; status?: string};
  requestKey?: string;
  status?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  turnTaskId?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The `{image}` and `{file}` frames a tool's output asks for, beside its `{toolResult}`. */
export const mediaFramesOf = (value: unknown): ChatTurnEvent[] => {
  const output = asRecord(value);
  const frames: ChatTurnEvent[] = [];
  const image = asRecord(output?.image);
  if (typeof image?.url === "string" && typeof image.mimeType === "string") {
    frames.push({image: {mimeType: image.mimeType, url: image.url}});
  }
  const file = asRecord(output?.file);
  if (
    typeof file?.url === "string" &&
    typeof file.mimeType === "string" &&
    typeof file.filename === "string"
  ) {
    frames.push({file: {filename: file.filename, mimeType: file.mimeType, url: file.url}});
  }
  return frames;
};

interface ChatConversation {
  conversation: HarnessConversationHandle;
  historyId: mongoose.Types.ObjectId;
  /** Set when this request created the history, which a failed submit removes again. */
  isNew: boolean;
}

/**
 * A conversation the bulk migration made has no registry agent to copy (the migration runs
 * without a harness), so its snapshot holds placeholders. The first turn fills in the registry
 * agent's prompt, step limit, fallbacks and model provider, keeping the model id it used.
 */
const adoptRegistryAgent = async ({
  conversationId,
  harness,
}: {
  conversationId: mongoose.Types.ObjectId;
  harness: NonNullable<GptRouteOptions["harness"]>;
}): Promise<void> => {
  const agent = harness.agent(GPT_CHAT_AGENT_NAME);
  if (!agent) {
    return;
  }
  // The filter makes this a no-op for any conversation the harness created itself.
  await registerHarnessConversation().updateOne(
    {
      _id: conversationId,
      "agent.model.provider": {$exists: false},
      migratedFrom: {$exists: true},
    },
    {
      $set: {
        "agent.fallbackModels": (agent.fallbackModels ?? []).map(({modelId, provider}) => ({
          modelId,
          provider,
        })),
        "agent.instructions": agent.instructions,
        "agent.maxSteps": agent.maxSteps,
        "agent.model.provider": agent.model.provider,
      },
    }
  );
};

/** Records the history on a conversation that predates `historyId`, once. */
/**
 * A history's `conversationId` is server-made, but a row written before that rule, or by a host
 * script, could point at a conversation that is not the caller's. Refuse it as not found.
 */
export const conversationBelongsTo = async ({
  conversationId,
  historyId,
  userId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<boolean> => {
  const record = await registerHarnessConversation().findOneOrNone({_id: conversationId});
  const ownerMismatch = Boolean(userId && record?.userId && !record.userId.equals(userId));
  const linkMismatch = Boolean(record?.historyId && !record.historyId.equals(historyId));
  return Boolean(record) && !ownerMismatch && !linkMismatch;
};

const assertConversationBelongsTo = async (params: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<void> => {
  if (!(await conversationBelongsTo(params))) {
    throw new APIError({status: 404, title: "Conversation not found"});
  }
};

export const linkHistory = async ({
  conversationId,
  historyId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
}): Promise<void> => {
  await registerHarnessConversation().updateOne(
    {_id: conversationId, historyId: {$exists: false}},
    {$set: {historyId}}
  );
};

/**
 * Safety net for a history the one-shot migration has not reached: copies it into a
 * conversation in one transaction, then the turn runs on it.
 */
export const migrateOnDemand = async ({
  harness,
  historyId,
}: {
  harness: NonNullable<GptRouteOptions["harness"]>;
  historyId: mongoose.Types.ObjectId;
}): Promise<mongoose.Types.ObjectId | undefined> => {
  const agent = harness.agent(GPT_CHAT_AGENT_NAME);
  const session = await mongoose.startSession();
  try {
    let conversationId: mongoose.Types.ObjectId | undefined;
    // A request that migrates the same history at once conflicts, retries, and reads the winner's id.
    await session.withTransaction(async () => {
      conversationId = (
        await migrateGptHistory({
          agent: agent
            ? {
                fallbackModels: agent.fallbackModels?.map(({modelId, provider}) => ({
                  modelId,
                  provider,
                })),
                instructions: agent.instructions,
                maxSteps: agent.maxSteps,
                model: {...agent.model},
              }
            : undefined,
          historyId,
          session,
        })
      ).conversationId;
    });
    return conversationId;
  } finally {
    await session.endSession();
  }
};

/**
 * The conversation a request runs in. A new chat gets a conversation and a history that
 * points at it before the first message is committed, because the commit's projection
 * finds the history by `conversationId`.
 */
const resolveChat = async ({
  body,
  options,
  userId,
}: {
  body: Record<string, unknown>;
  options: GptRouteOptions;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<ChatConversation> => {
  const harness = options.harness;
  if (!harness) {
    throw new APIError({status: 500, title: "No harness is configured"});
  }
  const loaded = body.historyId
    ? await loadHistory({
        createIfMissing: true,
        historyId: body.historyId,
        projectId: body.projectId,
        userId,
      })
    : undefined;
  // An unsaved history is a new chat whose id the client minted.
  const mintedId = loaded?.isNew ? loaded._id : undefined;
  const existing = loaded?.isNew ? undefined : loaded;
  const existingConversationId = existing?.get("conversationId") as
    | mongoose.Types.ObjectId
    | undefined;
  if (existing && existingConversationId) {
    await assertConversationBelongsTo({
      conversationId: existingConversationId,
      historyId: existing._id,
      userId,
    });
    await adoptRegistryAgent({conversationId: existingConversationId, harness});
    await linkHistory({conversationId: existingConversationId, historyId: existing._id});
    return {
      conversation: await harness.conversation(existingConversationId),
      historyId: existing._id,
      isNew: false,
    };
  }
  if (existing && existing.prompts.length > 0) {
    const migrated = await migrateOnDemand({harness, historyId: existing._id});
    if (migrated) {
      await linkHistory({conversationId: migrated, historyId: existing._id});
      return {
        conversation: await harness.conversation(migrated),
        historyId: existing._id,
        isNew: false,
      };
    }
  }
  const agent = harness.agent(GPT_CHAT_AGENT_NAME);
  if (!agent) {
    throw new APIError({
      detail: `The harness registry must list the "${GPT_CHAT_AGENT_NAME}" agent.`,
      status: 500,
      title: "harness-agent-missing",
    });
  }
  const modelId = typeof body.model === "string" && body.model ? body.model : undefined;
  // The conversation stores the history id, so tools resolve the chat without a lookup.
  const newHistoryId = existing?._id ?? mintedId ?? new mongoose.Types.ObjectId();
  const conversation = await harness.createConversation({
    agent,
    historyId: newHistoryId,
    ...(modelId ? {model: {modelId, provider: agent.model.provider}} : {}),
    userId,
  });
  if (existing) {
    // Claim the absent link atomically: a concurrent first send to the same empty history
    // may have linked its own conversation, and the last writer must not replace that link.
    const claimed = await GptHistory.updateOne(
      {_id: existing._id, $or: [{conversationId: {$exists: false}}, {conversationId: null}]},
      {$set: {conversationId: conversation.id}}
    );
    if (claimed.modifiedCount === 0) {
      await registerHarnessConversation().deleteOne({_id: conversation.id});
      return resolveChat({body, options, userId});
    }
    return {conversation, historyId: existing._id, isNew: false};
  }
  try {
    const created = await GptHistory.create({
      _id: newHistoryId,
      conversationId: conversation.id,
      prompts: [],
      userId,
      ...(typeof body.projectId === "string" && body.projectId ? {projectId: body.projectId} : {}),
    });
    return {conversation, historyId: created._id, isNew: true};
  } catch (error) {
    if (!mintedId || !isDuplicateKeyError(error)) {
      throw error;
    }
  }
  // A concurrent first send with the same minted id created the history first: drop this
  // request's conversation and join that one.
  await registerHarnessConversation().deleteOne({_id: conversation.id});
  return resolveChat({body, options, userId});
};

const hasAttachments = (body: Record<string, unknown>): boolean =>
  Array.isArray(body.attachments) && body.attachments.length > 0;

interface SupportedBody {
  /** The user's answer to the pending ask, sent instead of a prompt. */
  answer?: AskAnswer;
  prompt?: string;
}

const assertSupportedBody = ({
  body,
  options,
}: {
  body: Record<string, unknown>;
  options: GptRouteOptions;
}): SupportedBody => {
  if (body.askResponse !== undefined && hasAttachments(body)) {
    throw new APIError({status: 400, title: "attachments cannot be sent with askResponse"});
  }
  if (body.interrupt !== undefined && typeof body.interrupt !== "boolean") {
    throw new APIError({status: 400, title: "interrupt must be a boolean"});
  }
  const hasPrompt = typeof body.prompt === "string" && body.prompt.trim().length > 0;
  const isAnswer =
    resolveAskKinds(options.asks).length > 0 &&
    body.askResponse !== undefined &&
    body.askResponse !== null;
  if (!isAnswer) {
    if (!hasPrompt) {
      throw new APIError({status: 400, title: "prompt is required"});
    }
    return {prompt: body.prompt as string};
  }
  const answer = parseAskAnswer(body.askResponse);
  if (typeof body.prompt === "string" && body.prompt.length > 0) {
    throw new APIError({status: 400, title: "Send either prompt or askResponse, not both"});
  }
  if (!body.historyId) {
    throw new APIError({status: 400, title: "historyId is required with askResponse"});
  }
  return {answer};
};

/**
 * The turn's attachments as harness file parts. Rejects them when uploads are off or a URL
 * is client-only, and uploads `data:` attachments when storage is configured, before any
 * history or conversation exists.
 */
const prepareAttachments = async ({
  body,
  options,
  req,
  userId,
}: {
  body: Record<string, unknown>;
  options: GptRouteOptions;
  req: express.Request;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<HarnessFilePart[]> => {
  if (!hasAttachments(body)) {
    return [];
  }
  await assertFileUploadsEnabled(req, options.fileUploadsEnabled);
  const {modelParts, storedParts} = await buildAttachmentParts({
    attachments: validateAttachments(body.attachments),
    fileStorageService: options.fileStorageService,
    userId,
  });
  return storedParts.flatMap((part, index): HarnessFilePart[] => {
    if (part.type === "text") {
      return [];
    }
    const sent = modelParts[index];
    const original = sent && "url" in sent && sent.url !== part.url ? sent.url : undefined;
    const mediaType = part.mimeType ?? (part.type === "image" ? "image/*" : undefined);
    return [
      {
        ...("filename" in part && part.filename ? {filename: part.filename} : {}),
        ...(original?.startsWith("data:") ? {data: original} : {}),
        ...(part.gcsKey ? {gcsKey: part.gcsKey} : {}),
        ...(mediaType ? {mediaType} : {}),
        type: "file",
        url: part.url,
      },
    ];
  });
};

/** The text of the turn's assistant messages, which is what the history's reply row holds. */
export const replyTextOf = async ({
  conversationId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<string> => {
  const messages = await registerHarnessMessage()
    .find({conversationId, role: "assistant", turnTaskId})
    .sort({seq: 1})
    .lean();
  return messages
    .flatMap((message) => message.parts)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
};

const API_KEY_MISSING_ERROR = "per-request-api-key-missing";

interface TurnSettings {
  promptLabel?: string;
  promptName?: string;
  sessionId?: string;
  surface: AskSurface;
}

/** The registry prompt, session and surface a request selects; an admin only may pick a prompt. */
const parseTurnSettings = ({
  body,
  req,
}: {
  body: Record<string, unknown>;
  req: express.Request;
}): TurnSettings => {
  const promptName = typeof body.promptName === "string" ? body.promptName : undefined;
  const promptLabel = typeof body.promptLabel === "string" ? body.promptLabel : undefined;
  const isAdmin = (req.user as {admin?: boolean} | undefined)?.admin === true;
  if ((promptName || promptLabel) && !isAdmin) {
    throw new APIError({status: 403, title: "Prompt registry selection requires admin access"});
  }
  return {
    promptLabel,
    promptName,
    sessionId:
      (typeof body.sessionId === "string" ? body.sessionId : undefined) ??
      req.header("x-ai-session-id") ??
      undefined,
    surface: parseSurface(body.surface),
  };
};

/** The key a chat's earlier request left in this process, and the chat's conversation. */
const heldApiKey = async ({
  body,
  credentials,
  options,
  userId,
}: {
  body: Record<string, unknown>;
  credentials: ConversationCredentials;
  options: GptRouteOptions;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<{apiKey?: string; hasConversation: boolean}> => {
  if (!options.createModelFn || !body.historyId) {
    return {hasConversation: false};
  }
  // An unknown id is a chat the client minted; `resolveChat` creates it.
  const history = await loadHistory({
    createIfMissing: body.askResponse === undefined,
    historyId: body.historyId,
    projectId: undefined,
    userId,
  });
  const conversationId = history.get("conversationId") as mongoose.Types.ObjectId | undefined;
  if (!conversationId) {
    return {hasConversation: false};
  }
  return {apiKey: credentials.get(String(conversationId)), hasConversation: true};
};

interface TurnSetup {
  /** Prompt versions the turn used, for its trace. */
  prompts: HarnessPromptRef[];
  /** Instructions and surface the turn writes to the conversation when it starts. */
  settings: HarnessTurnSettings;
  trace: HarnessTraceOptions;
  uiBlocks: UiBlocksOptions | undefined;
}

/**
 * Builds the turn's system prompt the way the legacy engine does (app default prompt, request
 * prompt, project context, registry prompt, asks, blocks, compact line) and returns it as the
 * turn's settings (instructions and surface). The turn writes them to the conversation when it
 * starts, so a queued prompt never changes the running turn.
 */
const setupTurn = async ({
  aiService,
  body,
  historyId,
  options,
  req,
  settings,
  userId,
}: {
  aiService: AIService;
  body: Record<string, unknown>;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  req: express.Request;
  settings: TurnSettings;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<TurnSetup> => {
  const {promptLabel, promptName, sessionId, surface} = settings;
  const agentInstructions = options.harness?.agent(GPT_CHAT_AGENT_NAME)?.instructions;
  const stored = await GptHistory.findById(historyId).select({projectId: 1}).lean();
  // An admin-selected promptName replaces the system prompt, so the route default is skipped.
  const registryPrompt = promptName ? undefined : await loadRegistrySystemPrompt(options);
  const effective = await buildSystemPrompt({
    history: {projectId: stored?.projectId},
    options,
    projectId: body.projectId,
    registryPrompt: registryPrompt?.body,
    req,
    systemPrompt: body.systemPrompt ?? agentInstructions,
    userId,
  });
  const observability = await aiService.resolveGenerateObservability({
    promptLabel,
    promptName,
    sensitive: body.sensitive === true ? true : undefined,
    sessionId,
    systemPrompt: effective,
  });
  const promptRef = observability.promptRef ?? registryPrompt;
  const isSensitive = observability.sensitive || Boolean(registryPrompt?.sensitive);
  const uiBlocks = resolveUiBlocks(options.uiBlocks);
  const offeredKinds: AskKind[] = askKindsForSurface({
    kinds: resolveAskKinds(options.asks),
    surface,
  });
  const instructions =
    withTurnSystemPrompt({
      askKinds: offeredKinds,
      blocksPrompt: blocksPromptOf(uiBlocks),
      surface,
      systemPrompt: observability.systemPrompt,
    }) ??
    agentInstructions ??
    "";
  return {
    prompts: promptRef ? [promptRef] : [],
    settings: {instructions, surface},
    trace: {...(isSensitive ? {sensitive: true} : {}), ...(sessionId ? {sessionId} : {})},
    uiBlocks,
  };
};

interface FinalizedReply {
  /** The `{blocks}` report, when uiBlocks is on and the reply is not empty. */
  blocks?: {errors: BlockError[]; ok: boolean; warnings: BlockError[]};
  /** The text the history stores, with validation errors appended when the document is invalid. */
  stored: string;
  /** The text the client shows: the document after id-fill, repair and sanitizing. */
  shown: string;
}

/** Validates the reply as a blocks document, repairing it once when the route asks to. */
const finalizeReply = async ({
  aiService,
  callbackNames,
  reply,
  uiBlocks,
}: {
  aiService: AIService | undefined;
  callbackNames: BlockCallbackNames;
  reply: string;
  uiBlocks: UiBlocksOptions | undefined;
}): Promise<FinalizedReply> => {
  // The legacy engine stores the reply without its surrounding whitespace.
  if (!uiBlocks || reply.trim() === "") {
    return {shown: reply, stored: reply.trim()};
  }
  const allowHtml = uiBlocks.html === true;
  const imageHosts = uiBlocks.imageHosts;
  const document = reply.trim();
  let shown = fillMissingActionIds(document) ?? document;
  let check = checkBlockDocument(shown, callbackNames, allowHtml, imageHosts);
  if (!check.ok && uiBlocks.repair === true && aiService) {
    const next = await repairBlockDocument({aiService, errors: check.errors, text: shown});
    if (next !== undefined) {
      shown = next;
      check = checkBlockDocument(shown, callbackNames, allowHtml, imageHosts);
    }
  }
  if (allowHtml && check.ok) {
    const sanitized = sanitizeBlocksText(shown);
    if (sanitized.changed) {
      shown = sanitized.text;
      check = checkBlockDocument(shown, callbackNames, allowHtml, imageHosts);
    }
  }
  return {
    blocks: check,
    shown,
    stored: check.ok ? shown : storedBlockText(shown, check.errors),
  };
};

/** Rewrites the projected reply row when the stored text differs from what the model said. */
const storeReplyText = async ({
  historyId,
  reply,
  stored,
}: {
  historyId: mongoose.Types.ObjectId;
  reply: string;
  stored: string;
}): Promise<void> => {
  if (stored === reply) {
    return;
  }
  const history = await GptHistory.findById(historyId).select({prompts: 1}).lean();
  const index = (history?.prompts ?? []).findLastIndex(
    (row) => row.type === "assistant" && row.text === reply
  );
  if (index < 0) {
    return;
  }
  await GptHistory.updateOne({_id: historyId}, {$set: {[`prompts.${index}.text`]: stored}});
};

/**
 * Finishes a reply on any stream that sees its turn end: validates it as a blocks document and
 * rewrites the stored row. It is idempotent (a stored row no longer matches the raw reply), so
 * when the stream that started the turn is gone, the stream that resumes it does the work and
 * the history never keeps unsanitized block text.
 */
export const finalizeStoredReply = async ({
  aiService,
  historyId,
  options,
  reply,
}: {
  aiService: AIService | undefined;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  reply: string;
}): Promise<FinalizedReply> => {
  const uiBlocks = resolveUiBlocks(options.uiBlocks);
  const finalized = await finalizeReply({
    aiService,
    callbackNames: blockCallbackNames(uiBlocks),
    reply,
    uiBlocks,
  });
  await storeReplyText({historyId, reply, stored: finalized.stored});
  return finalized;
};

/** What a turn adds to its harness start: the prompt versions and the trace fields. */
type TurnSetupOptions = Pick<TurnSetup, "prompts" | "settings" | "trace">;

interface ResumedTurn {
  /** Frames that open the stream: `{askResolved}` and an approval's denied `{toolResult}`. */
  frames: ChatTurnEvent[];
  turn: Awaited<ReturnType<HarnessConversationHandle["answerClientTool"]>>;
}

/**
 * An accepted `files` answer goes through the same checks as on the legacy engine: every `fileId`
 * must be an upload of the caller, and each file must fit the byte cap and match its type. The
 * conversation then stores only each file's metadata (never its bytes, as on the legacy
 * engine); the bytes reach the model for the answering turn through a transient in-memory key.
 */
const checkedFilesAnswer = async ({
  answer,
  ask,
  options,
  userId,
}: {
  answer: AskResponse;
  ask: HarnessAsk;
  options: GptRouteOptions;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<AskResponse> => {
  if (ask.kind !== "files" || answer.action !== "accept") {
    return answer;
  }
  const files = await resolveAskFiles({
    fileStorageService: options.fileStorageService,
    files: (answer.content as {files: Parameters<typeof resolveAskFiles>[0]["files"]}).files,
    maxFileSizeBytes: resolveMaxFileSizeBytes(options.asks),
    userId,
  });
  const stored = storedFilesAnswer(files) as {content: Record<string, unknown>};
  return {
    action: "accept",
    content: {
      ...stored.content,
      loadKey: rememberTransientAskFiles(files),
    },
  };
};

/**
 * Resolves the client-side call the conversation waits on and starts the turn that follows:
 * with the user's answer, or, for a new prompt, with a `user_sent_message` cancel and the
 * prompt as the next message. Returns undefined when nothing waits, so the prompt is submitted.
 */
const resumePendingCall = async ({
  answer,
  attachments,
  conversation,
  historyId,
  options,
  prompt,
  requestId,
  turnOptions,
  userId,
}: {
  answer: AskAnswer | undefined;
  attachments: HarnessFilePart[];
  conversation: HarnessConversationHandle;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  prompt: string | undefined;
  requestId: string;
  turnOptions: TurnSetupOptions;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<ResumedTurn | undefined> => {
  const pending = await loadPendingCall(conversation.document._id);
  if (answer) {
    const ask =
      pending?.toolCallId === answer.toolCallId ? askOfPendingCall({options, pending}) : undefined;
    if (!pending || !ask) {
      throw staleAskError(answer.toolCallId);
    }
    assertValidAnswer({ask, response: answer.response});
    const response = answer.response as AskResponse;
    const result = toolResultOfAnswer({
      answer: await checkedFilesAnswer({answer: response, ask, options, userId}),
      pending,
    });
    const turn = await answerPendingCall({
      conversation,
      pending,
      request: {...turnOptions, requestId, result, toolCallId: pending.toolCallId},
    });
    await clearPendingAsk({historyId, toolCallId: pending.toolCallId});
    const denied = result as {approved?: boolean; reason?: string};
    return {
      frames: [
        {askResolved: {action: response.action, toolCallId: pending.toolCallId}},
        ...(pending.kind === "approval" && denied.approved === false
          ? [
              {
                toolResult: {
                  result: denied,
                  toolCallId: pending.toolCallId,
                  toolName: pending.toolName,
                },
              },
            ]
          : []),
      ],
      turn,
    };
  }
  if (!pending) {
    return undefined;
  }
  try {
    const turn = await answerPendingCall({
      conversation,
      pending,
      request: {
        ...turnOptions,
        attachments,
        content: prompt,
        requestId,
        result: cancelResultOf(pending),
        toolCallId: pending.toolCallId,
      },
    });
    await clearPendingAsk({historyId, toolCallId: pending.toolCallId});
    return {
      frames: [{askResolved: {action: "cancel", toolCallId: pending.toolCallId}}],
      turn,
    };
  } catch (error: unknown) {
    // Another request answered the call first, so the prompt starts a turn of its own.
    if (isAPIError(error) && error.code === HARNESS_ERRORS.clientToolNotPending.code) {
      return undefined;
    }
    throw error;
  }
};

/** `answerClientTool`, with a lost race reported as the 409 for an ask that is no longer pending. */
const answerPendingCall = async ({
  conversation,
  pending,
  request,
}: {
  conversation: HarnessConversationHandle;
  pending: NonNullable<Awaited<ReturnType<typeof loadPendingCall>>>;
  request: Parameters<HarnessConversationHandle["answerClientTool"]>[0];
}): Promise<ResumedTurn["turn"]> => {
  try {
    return await conversation.answerClientTool(request);
  } catch (error: unknown) {
    if (
      request.content === undefined &&
      isAPIError(error) &&
      error.code === HARNESS_ERRORS.clientToolNotPending.code
    ) {
      throw staleAskError(pending.toolCallId);
    }
    throw error;
  }
};

/**
 * `/gpt/prompt` on the durable harness for a text turn: submit the prompt, then turn the
 * conversation's event log into the SSE frames the legacy engine sends (`started`, `text`,
 * `done`), each with an `id:` line holding the event's seq. `isClosed` reports a client
 * that left; the turn keeps running on the harness either way.
 */
export const runHarnessChatTurn = async ({
  body,
  credentials,
  isClosed,
  options,
  req,
  sink,
}: {
  body: Record<string, unknown>;
  credentials: ConversationCredentials;
  isClosed: () => boolean;
  options: GptRouteOptions;
  req: express.Request;
  sink: ChatTurnSink;
}): Promise<void> => {
  const isView = req.header(CHAT_VIEW_HEADER) === "1";
  const settings = parseTurnSettings({body, req});
  const {answer, prompt} = assertSupportedBody({body, options});
  const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
  const apiKey = req.header("x-ai-api-key") || undefined;
  const held = apiKey
    ? {hasConversation: false}
    : await heldApiKey({body, credentials, options, userId});
  const aiService = resolveAiService(req, options, body.model as string | undefined, held.apiKey);
  if (!aiService) {
    sink.open();
    // A chat that exists was started with a key this instance no longer holds.
    if (held.hasConversation) {
      sink.emit({error: API_KEY_MISSING_ERROR});
      sink.emit({done: true, historyId: String(body.historyId)});
      return;
    }
    sink.emit({text: DEMO_RESPONSE});
    sink.emit({done: true});
    return;
  }
  const attachments = await prepareAttachments({body, options, req, userId});
  const {conversation, historyId, isNew} = await resolveChat({body, options, userId});
  const conversationId = conversation.document._id;
  const historyIdText = String(historyId);
  const requestId = req.header("x-request-id") || randomUUID();
  if (apiKey) {
    credentials.set({apiKey, conversationId: String(conversationId)});
    // The key itself stays in this process; the flag lets a runner without it fail the turn.
    await registerHarnessConversation().updateOne(
      {_id: conversationId},
      {$set: {requiresApiKey: true}}
    );
  }
  // Sync-enabled models are soft-deleted. A chat whose id the client minted is kept live and
  // empty: the client retries or resumes with that id, and a soft-deleted id is a 404.
  const discardNewChat = async (): Promise<void> => {
    if (isNew && !body.historyId) {
      await GptHistory.updateOne({_id: historyId}, {$set: {deleted: true}});
      await registerHarnessConversation().deleteOne({_id: conversationId});
    }
  };
  // Send now: stop the turn the conversation is running, keeping its partial reply, first.
  if (body.interrupt === true && !isNew && options.harness) {
    await interruptConversation({
      conversationId,
      harness: options.harness,
      historyId,
      userId,
      waitMs: options.interruptWaitMs,
    });
  }
  let setup: TurnSetup;
  try {
    setup = await setupTurn({
      aiService,
      body,
      historyId,
      options,
      req,
      settings,
      userId,
    });
  } catch (error: unknown) {
    await discardNewChat();
    throw error;
  }
  const turnOptions: TurnSetupOptions = {
    prompts: setup.prompts,
    settings: setup.settings,
    trace: setup.trace,
  };
  const callbackNames = blockCallbackNames(setup.uiBlocks);
  // With uiBlocks the reply is one document, sent after validation, so no draft is painted.
  const isHoldingText = setup.uiBlocks !== undefined;

  // An answer or a prompt first resolves the call the conversation waits on. That starts the
  // turn before the headers go out, so a stale or invalid answer is a status code, not a frame.
  const resumed = await resumePendingCall({
    answer,
    attachments,
    conversation,
    historyId,
    options,
    prompt,
    requestId,
    turnOptions,
    userId,
  });

  // Headers go out before the submit, so a commit that fails ends the stream with `{error}`.
  sink.open();
  let turnTaskId: string;
  try {
    for (const frame of resumed?.frames ?? []) {
      sink.emit(frame);
    }
    // A prompt sent while a turn runs queues behind it; its stream attaches when it starts.
    const startedId = resumed
      ? String(resumed.turn._id)
      : await submitOrQueue({
          conversation,
          isClosed,
          submit: {...turnOptions, attachments, content: prompt ?? "", requestId},
        });
    if (!startedId) {
      return;
    }
    turnTaskId = startedId;
    // A queued prompt that started while the previous turn waited on an ask settled that ask.
    const staleAskId = resumed
      ? undefined
      : await clearStalePendingAsk({conversationId, historyId});
    if (staleAskId) {
      sink.emit({askResolved: {action: "cancel", toolCallId: staleAskId}});
    }
  } catch (error: unknown) {
    await discardNewChat();
    throw error;
  }

  const events = registerHarnessEvent();
  const [startedEvent] = await events
    .find({streamId: conversationId, taskId: turnTaskId, type: HARNESS_EVENT_TYPES.turnStarted})
    .select({seq: 1})
    .limit(1)
    .lean();
  sink.emit(
    {historyId: historyIdText, started: true, streamId: turnTaskId},
    startedEvent ? {id: startedEvent.seq} : undefined
  );
  const tracker = isView
    ? createViewTracker({
        conversationId,
        historyId,
        write: (frame, meta) => sink.emit(frame, meta),
      })
    : undefined;
  tracker?.markBusy();
  await tracker?.send(startedEvent ? {id: startedEvent.seq} : undefined);
  // Every frame the turn sends also updates the view.
  const emit: ChatTurnSink["emit"] = (frame, meta) => {
    tracker?.apply(frame);
    sink.emit(frame, meta);
  };

  let cursor = startedEvent?.seq ?? 0;
  let sentText = "";
  let requestKey: string | undefined;
  while (!isClosed()) {
    const page = await events
      .find({seq: {$gt: cursor}, streamId: conversationId})
      .sort({seq: 1})
      .limit(EVENT_PAGE_SIZE)
      .lean();
    for (const event of page) {
      cursor = event.seq;
      const payload = (event.payload ?? {}) as TurnEventPayload;
      if (payload.turnTaskId !== turnTaskId) {
        continue;
      }
      if (event.type === HARNESS_EVENT_TYPES.delta && payload.text) {
        const isNewRequest = requestKey !== undefined && payload.requestKey !== requestKey;
        requestKey = payload.requestKey;
        // A retried model request restarts the reply, so the client replaces what it shows.
        if (isHoldingText) {
          continue;
        }
        sentText = isNewRequest ? payload.text : sentText + payload.text;
        emit(isNewRequest ? {replace: "text", text: sentText} : {text: payload.text}, {
          id: event.seq,
        });
        continue;
      }
      if (event.type === HARNESS_EVENT_TYPES.toolStarted) {
        emit(
          {
            toolCall: {
              args: payload.args ?? {},
              toolCallId: payload.toolCallId ?? "",
              toolName: payload.toolName ?? "",
            },
          },
          {id: event.seq}
        );
        continue;
      }
      if (event.type === HARNESS_EVENT_TYPES.toolFinished) {
        const isOk = payload.outcome?.status === "completed";
        const result = isOk
          ? (payload.outcome?.result?.value ?? null)
          : (payload.outcome?.error ?? `Tool call ${payload.outcome?.status ?? "ended"}`);
        emit(
          {
            toolResult: {
              result,
              toolCallId: payload.toolCallId ?? "",
              toolName: payload.toolName ?? "",
            },
          },
          {id: event.seq}
        );
        if (isOk) {
          for (const frame of mediaFramesOf(result)) {
            emit(frame, {id: event.seq});
          }
        }
        continue;
      }
      if (event.type !== HARNESS_EVENT_TYPES.turnFinished) {
        continue;
      }
      // An aborted turn keeps the partial reply the interrupt saved on the history.
      if (payload.status === "aborted") {
        emit({interrupted: true}, {id: event.seq});
        await tracker?.sendTurnEnd({id: event.seq});
        emit({done: true, historyId: historyIdText}, {id: event.seq});
        return;
      }
      // Deltas are best effort; the committed reply is what the history holds.
      const reply = await replyTextOf({conversationId, turnTaskId});
      const finalized = await finalizeReply({
        aiService,
        callbackNames,
        reply,
        uiBlocks: setup.uiBlocks,
      });
      if (finalized.shown && finalized.shown !== sentText) {
        emit(isHoldingText ? {text: finalized.shown} : {replace: "text", text: finalized.shown}, {
          id: event.seq,
        });
      }
      await storeReplyText({historyId, reply, stored: finalized.stored});
      if (payload.status === "failed") {
        emit({error: payload.outcome?.error ?? "The reply failed"}, {id: event.seq});
      }
      const pendingAsk =
        payload.outcome?.result?.finishReason === "client-tool"
          ? await recordPendingAsk({conversationId, historyId, options})
          : undefined;
      if (pendingAsk) {
        emit({ask: pendingAsk, historyId: historyIdText}, {id: event.seq});
      }
      if (finalized.blocks) {
        emit({blocks: finalized.blocks}, {id: event.seq});
      }
      await tracker?.sendTurnEnd({
        id: event.seq,
        pendingAsk: pendingAsk ? {toolCallId: pendingAsk.toolCallId} : undefined,
      });
      const title = await titleFor({
        aiService,
        historyId,
        options,
        prompt: prompt ?? "",
        reply,
        req,
      });
      emit(
        {
          done: true,
          historyId: historyIdText,
          ...(pendingAsk ? {pendingAsk: {toolCallId: pendingAsk.toolCallId}} : {}),
          ...(title ? {title} : {}),
        },
        {id: event.seq}
      );
      return;
    }
    if (page.length === 0) {
      await sleep(EVENT_POLL_INTERVAL);
    }
  }
};

/** Projects the call the finished turn waits on onto the history as `pendingAsk`. */
export const recordPendingAsk = async ({
  conversationId,
  historyId,
  options,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
}): Promise<HarnessAsk | undefined> => {
  const pending = await loadPendingCall(conversationId);
  const ask = pending ? askOfPendingCall({options, pending}) : undefined;
  if (!ask) {
    return undefined;
  }
  await writePendingAsk({ask, historyId});
  return ask;
};

/** The chat's title, generating one after the first reply. */
const titleFor = async ({
  aiService,
  historyId,
  options,
  prompt,
  reply,
  req,
}: {
  aiService: ReturnType<typeof resolveAiService>;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  prompt: string;
  reply: string;
  req: express.Request;
}): Promise<string | undefined> => {
  const history = await GptHistory.findById(historyId).select({title: 1});
  if (!history) {
    return undefined;
  }
  if (history.title || !aiService || !reply) {
    return history.title ?? undefined;
  }
  const generated = await generateTitle(
    prompt,
    reply,
    aiService,
    options,
    req.headers["x-ai-api-key"] as string | undefined
  );
  if (!generated) {
    return undefined;
  }
  return saveTitle({history, title: generated});
};
