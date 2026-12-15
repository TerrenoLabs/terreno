import {randomUUID} from "node:crypto";
import {type APIError, isAPIError} from "@terreno/api";
import {
  type AskKind,
  type AskResponse,
  type AskSurface,
  askKindsForSurface,
  type BlockError,
  parseBlocks,
} from "@terreno/blocks";
import type express from "express";
import mongoose from "mongoose";

import {HARNESS_ERRORS} from "../harness/errors";
import type {Harness, HarnessConversationHandle} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {isSensitiveModelCall} from "../harness/sensitivity";
import {migrateGptHistory} from "../migrations/gptHistoryToHarness";
import {GptHistory, linkableHistoryFilter} from "../models/gptHistory";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import type {GptRouteOptions, UiBlocksOptions} from "../types";
import {
  GPT_CHAT_AGENT_NAME,
  HARNESS_EVENT_TYPES,
  type HarnessAnswerRestoreWriter,
  type HarnessConversationDocument,
  type HarnessFilePart,
  type HarnessMessageDocument,
  type HarnessPendingToolCall,
  type HarnessPromptRef,
  type HarnessTraceOptions,
  type HarnessTurnAbortHandler,
  type HarnessTurnFinalizer,
  type HarnessTurnSettings,
} from "../types/harness";
import {AIService} from "./aiService";
import {resolveAskFiles, storedFilesAnswer} from "./askFiles";
import {type AskIdentity, askIdentityFrame, askIdentityOf, isSameAsk} from "./askIdentity";
import {resolveAskKinds, resolveMaxFileSizeBytes} from "./asks";
import {conversationUiBlocksOf, isHoldingStreamText, publicReplyText} from "./blockDrafts";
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
  cleanStepText,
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
  staleAskError,
  storedBlockText,
  validateAttachments,
  withTurnSystemPrompt,
} from "./chatTurn";
import type {ConversationCredentials} from "./conversationCredentials";
import {assertFileUploadsEnabled, isFileUploadsEnabled} from "./fileUploadsGate";
import {fillMissingActionIds} from "./fillActionIds";
import {isImageOutputModel} from "./generateImageTool";
import {CHAT_VIEW_HEADER, createViewTracker} from "./gptViewState";
import {
  askIdOf,
  askOfPendingCall,
  assertValidAnswer,
  cancelResultOf,
  clearPendingAsk,
  type HarnessAsk,
  loadPendingCall,
  toolResultOfAnswer,
  writePendingAsk,
} from "./harnessChatAsks";
import {
  finalizeInterruptedTurn,
  interruptConversation,
  interruptedTurnFrames,
  submitOrQueue,
} from "./harnessChatControl";
import {createChatModelInputLoader, storeAnswerFiles} from "./harnessChatInputs";
import {claimChatRequest, conversationBelongsTo, isRequestRecorded} from "./harnessChatRequests";
import {
  createEventWaiter,
  endingSlots,
  framesOfEvent,
  signFrames,
  type TurnEventPayload,
  type TurnFrameState,
  turnTaskIdOfEvent,
} from "./harnessTurnFrames";
import {finishAbandonedChatDeletes, reopenAfterAbandonedDeletes} from "./historyDeletes";
import {createKeyedModel, redactCredential} from "./keyedModel";
import {
  chatError,
  fileLogRef,
  type LogToken,
  logFailureRef,
  logToken,
  publicDetail,
} from "./safeLog";
import {sanitizeBlocksText} from "./sanitizeHtml";
import {resolveTurnSkills} from "./skills";

export {GPT_CHAT_AGENT_NAME};

const EVENT_PAGE_SIZE = 200;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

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

/** Throws 404 when the conversation is not the caller's, or does not project this history. */
const assertConversationBelongsTo = async (params: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<void> => {
  if (!(await conversationBelongsTo(params))) {
    throw chatError({status: 404, title: "Conversation not found"});
  }
};

/** Records the history on a conversation that predates `historyId`, once. */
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

/** Whether the route makes this chat's replies block documents. */
const isBlocksChat = (options: GptRouteOptions): boolean =>
  resolveUiBlocks(options.uiBlocks) !== undefined;

/**
 * Records the route's `uiBlocks` on a conversation from before the flag (a migrated chat, or one
 * started before it shipped), so its draft rule stops guessing from the reply's text. A flag
 * already set is the chat's own and is kept.
 */
const adoptUiBlocks = async ({
  conversationId,
  options,
}: {
  conversationId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
}): Promise<void> => {
  await registerHarnessConversation().updateOne(
    {_id: conversationId, uiBlocks: {$exists: false}},
    {$set: {uiBlocks: isBlocksChat(options)}}
  );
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
    throw chatError({status: 500, title: "No harness is configured"});
  }
  const loaded = body.historyId
    ? await loadHistory({
        createIfMissing: body.askResponse === undefined,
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
    // A delete whose process exited mid-way leaves the chat closed; it is reopened here.
    await reopenAfterAbandonedDeletes({
      conversationId: existingConversationId,
      historyId: existing._id,
    });
    await adoptRegistryAgent({conversationId: existingConversationId, harness});
    await adoptUiBlocks({conversationId: existingConversationId, options});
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
      await adoptUiBlocks({conversationId: migrated, options});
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
    throw chatError({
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
    uiBlocks: isBlocksChat(options),
    userId,
  });
  if (existing) {
    // Claim the absent link atomically: a concurrent first send to the same empty history
    // may have linked its own conversation, and the last writer must not replace that link.
    // The version bump fences a document save loaded before the link, as the migration's does:
    // a transcript edit the legacy check admitted cannot land once the durable engine owns it.
    // Fenced on a live history too: a delete that won leaves nothing for this send to run in.
    const claimed = await GptHistory.updateOne(linkableHistoryFilter(existing._id), {
      $inc: {__v: 1},
      $set: {conversationId: conversation.id},
    });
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
    throw chatError({status: 400, title: "attachments cannot be sent with askResponse"});
  }
  if (body.interrupt !== undefined && typeof body.interrupt !== "boolean") {
    throw chatError({status: 400, title: "interrupt must be a boolean"});
  }
  const hasPrompt = typeof body.prompt === "string" && body.prompt.trim().length > 0;
  const isAnswer =
    resolveAskKinds(options.asks).length > 0 &&
    body.askResponse !== undefined &&
    body.askResponse !== null;
  if (!isAnswer) {
    if (!hasPrompt) {
      throw chatError({status: 400, title: "prompt is required"});
    }
    return {prompt: body.prompt as string};
  }
  const answer = parseAskAnswer(body.askResponse);
  if (typeof body.prompt === "string" && body.prompt.length > 0) {
    throw chatError({status: 400, title: "Send either prompt or askResponse, not both"});
  }
  if (!body.historyId) {
    throw chatError({status: 400, title: "historyId is required with askResponse"});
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
    // `image/*` marks an image whose type the client left out; the engine never sends it as a type.
    const mediaType = part.mimeType ?? (part.type === "image" ? "image/*" : undefined);
    // A stored file keeps only its reference: the engine loads it on each request.
    const isInline = !part.gcsKey && original?.startsWith("data:");
    return [
      {
        ...("filename" in part && part.filename ? {filename: part.filename} : {}),
        ...(isInline ? {data: original} : {}),
        ...(part.gcsKey ? {gcsKey: part.gcsKey} : {}),
        ...(mediaType ? {mediaType} : {}),
        type: "file",
        url: part.url,
      },
    ];
  });
};

/**
 * Deletes the files `prepareAttachments` uploaded for a request that will not run. Best effort:
 * a failure is logged by ref, and the file stays as an unreferenced upload.
 */
const discardUploads = async ({
  attachments,
  options,
}: {
  attachments: ReadonlyArray<HarnessFilePart>;
  options: GptRouteOptions;
}): Promise<void> => {
  const storage = options.fileStorageService;
  if (!storage || !("delete" in storage)) {
    return;
  }
  for (const part of attachments) {
    if (!part.gcsKey) {
      continue;
    }
    try {
      await storage.delete(part.gcsKey);
    } catch (error: unknown) {
      logFailureRef({
        context: {file: fileLogRef(part.gcsKey)},
        error,
        message: "Could not delete an upload of a request a retry took over",
      });
    }
  }
};

/**
 * The reply a turn's assistant messages make, by the legacy engine's rule: a message that calls a
 * tool adds no text (its text is the model thinking aloud), and the others add their cleaned
 * text. When nothing else is said, the last tool step's text that is a valid block document is
 * the reply, since models often write the answer beside a tool call and then stop.
 */
const replyOfMessages = (
  messages: ReadonlyArray<Pick<HarnessMessageDocument, "parts">>
): string => {
  let reply = "";
  let toolStepDocument = "";
  for (const message of messages) {
    const cleaned = cleanStepText(
      message.parts.map((part) => (part.type === "text" ? part.text : "")).join("")
    );
    if (message.parts.some((part) => part.type === "tool-call")) {
      if (cleaned && parseBlocks(cleaned).ok) {
        toolStepDocument = cleaned;
      }
      continue;
    }
    if (cleaned) {
      toolStepDocument = "";
      reply += cleaned;
    }
  }
  return reply.trim() === "" && toolStepDocument ? toolStepDocument : reply;
};

/** The reply text of a turn, which is what the history's reply row holds. */
const replyTextOf = async ({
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
  return replyOfMessages(messages);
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
    throw chatError({status: 403, title: "Prompt registry selection requires admin access"});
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
  modelId,
  options,
  req,
  settings,
  userId,
}: {
  aiService: AIService;
  body: Record<string, unknown>;
  historyId: mongoose.Types.ObjectId;
  /** The model the conversation's turns run on. */
  modelId: string | undefined;
  options: GptRouteOptions;
  req: express.Request;
  settings: TurnSettings;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<TurnSetup> => {
  const {promptLabel, promptName, sessionId, surface} = settings;
  // An image-output model takes no tools, so it gets no skills and no ask prompt either.
  const supportsTools = !isImageOutputModel(modelId);
  const turnSkills = await resolveTurnSkills({
    isEnabled: options.skills === true,
    prompt: body.prompt,
    supportsTools,
    userId,
  });
  const agentInstructions = options.harness?.agent(GPT_CHAT_AGENT_NAME)?.instructions;
  const stored = await GptHistory.findById(historyId).select({projectId: 1}).lean();
  // An admin-selected promptName replaces the system prompt, so the route default is skipped.
  const registryPrompt = promptName ? undefined : await loadRegistrySystemPrompt(options);
  const built = await buildSystemPrompt({
    history: {projectId: stored?.projectId},
    options,
    projectId: body.projectId,
    registryPrompt: registryPrompt?.body,
    req,
    systemPrompt: body.systemPrompt ?? agentInstructions,
    userId,
  });
  // Skill sections follow the request's system prompt, as on the legacy engine.
  const effective =
    built && turnSkills.systemPrompt
      ? `${built}\n\n${turnSkills.systemPrompt}`
      : (built ?? turnSkills.systemPrompt);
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
  const offeredKinds: AskKind[] = supportsTools
    ? askKindsForSurface({kinds: resolveAskKinds(options.asks), surface})
    : [];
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
    // The route's tool policy and step cap carry into the durable turn, as on the legacy engine.
    settings: {
      instructions,
      ...(options.maxSteps === undefined ? {} : {maxSteps: options.maxSteps}),
      surface,
      ...(options.toolChoice === undefined ? {} : {toolChoice: options.toolChoice}),
    },
    trace: {...(isSensitive ? {sensitive: true} : {}), ...(sessionId ? {sessionId} : {})},
    uiBlocks,
  };
};

/** The sensitive flag and session a turn's trace carries, which its follow-up calls keep. */
interface TurnTracePolicy {
  sensitive?: boolean;
  sessionId?: string;
}

/**
 * Reads the turn's trace policy from the `ObsTrace` its task writes under. A turn on a conversation
 * an earlier sensitive turn wrote is sensitive too (D35), so its repair and title calls keep no
 * provider text.
 */
const turnTracePolicyOf = async ({
  conversationId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<TurnTracePolicy> => {
  const task = await registerHarnessTask().findById(turnTaskId).select({traceId: 1}).lean();
  const trace = task?.traceId
    ? await registerObsTrace().findById(task.traceId).select({sessionId: 1}).lean()
    : null;
  const isSensitive = await isSensitiveModelCall({
    conversationId,
    models: {
      conversation: registerHarnessConversation(),
      message: registerHarnessMessage(),
      task: registerHarnessTask(),
      trace: registerObsTrace(),
    },
    taskId: turnTaskId,
  });
  return {
    ...(isSensitive ? {sensitive: true} : {}),
    ...(trace?.sessionId ? {sessionId: trace.sessionId} : {}),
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
  traceOf,
  uiBlocks,
}: {
  aiService: AIService | undefined;
  callbackNames: BlockCallbackNames;
  reply: string;
  /** The turn's trace policy, read only when a repair runs. */
  traceOf: () => Promise<TurnTracePolicy>;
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
    const next = await repairBlockDocument({
      aiService,
      errors: check.errors,
      observability: await traceOf(),
      text: shown,
    });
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

/**
 * Writes the stored reply on the turn's projected reply row: the turn's last assistant row (found
 * by its `streamId`, so a later turn is never touched). The projection gives a tool step's text
 * no row, so a reply that falls back to a tool step's document gets a new row. Writing the same
 * text again changes nothing, so a replayed finalizer is safe.
 */
const storeReplyText = async ({
  historyId,
  model,
  session,
  stored,
  turnTaskId,
}: {
  historyId: mongoose.Types.ObjectId;
  model?: string;
  /** The turn's outcome commit: the reply lands with it, or not at all once the turn is fenced. */
  session: mongoose.ClientSession;
  stored: string;
  turnTaskId: string;
}): Promise<void> => {
  const history = await GptHistory.findById(historyId).select({prompts: 1}).session(session).lean();
  const index = (history?.prompts ?? []).findLastIndex(
    (row) => row.type === "assistant" && row.streamId === turnTaskId
  );
  if (index < 0) {
    if (!stored) {
      return;
    }
    await GptHistory.updateOne(
      {_id: historyId, prompts: {$not: {$elemMatch: {streamId: turnTaskId, type: "assistant"}}}},
      {
        $push: {
          prompts: {
            ...(model ? {model} : {}),
            status: "complete",
            streamId: turnTaskId,
            text: stored,
            type: "assistant",
          },
        },
      },
      {session}
    );
    return;
  }
  if (history?.prompts?.[index]?.text === stored) {
    return;
  }
  await GptHistory.updateOne(
    {_id: historyId, [`prompts.${index}.streamId`]: turnTaskId},
    {$set: {[`prompts.${index}.text`]: stored}},
    {session}
  );
};

/** What the chat finalizer leaves on a finished turn's result, for every stream to send. */
export interface ChatTurnFinalized {
  /** The ask the turn ends waiting on. */
  ask?: HarnessAsk;
  /** The `{blocks}` report, when uiBlocks is on and the reply is not empty. */
  blocks?: FinalizedReply["blocks"];
  /** The text the client shows: the reply, or the blocks document after id-fill and repair. */
  shown: string;
}

/** The chat finalizer's result on a `turn.finished` event, when the turn was finalized. */
const chatFinalizedOf = (payload: TurnEventPayload): ChatTurnFinalized | undefined => {
  const chat = asRecord(payload.outcome?.result?.finalized)?.chat;
  return asRecord(chat) ? (chat as unknown as ChatTurnFinalized) : undefined;
};

/** The text of the user message a turn answers: the last one before its first reply. */
const promptOfTurn = async ({
  conversationId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<string> => {
  const messages = registerHarnessMessage();
  const [firstReply] = await messages
    .find({conversationId, role: "assistant", turnTaskId})
    .sort({seq: 1})
    .select({seq: 1})
    .limit(1)
    .lean();
  const [prompt] = await messages
    .find({conversationId, role: "user", ...(firstReply ? {seq: {$lt: firstReply.seq}} : {})})
    .sort({seq: -1})
    .limit(1)
    .lean();
  return (prompt?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
};

/**
 * The AIService a finished turn's follow-up calls (block repair, title) use. A chat started with
 * a per-request key uses that key when this process holds it, and otherwise none: it never falls
 * back to server credentials (D4).
 */
const followUpAiService = ({
  apiKey,
  conversation,
  options,
  requiresApiKey,
}: {
  apiKey: string | undefined;
  conversation: HarnessConversationDocument;
  options: GptRouteOptions;
  /** The turn's own key requirement; the conversation's flag when the harness gives none. */
  requiresApiKey: boolean | undefined;
}): AIService | undefined => {
  const modelId = conversation.agent?.model?.modelId;
  if (requiresApiKey ?? conversation.requiresApiKey) {
    return apiKey && options.createModelFn
      ? new AIService({
          model: createKeyedModel({apiKey, createModelFn: options.createModelFn, modelId}),
        })
      : undefined;
  }
  const serverModel = modelId ? options.createServerModelFn?.(modelId) : undefined;
  return serverModel ? new AIService({model: serverModel}) : options.aiService;
};

/**
 * Runs an optional step of a finished turn's finalizer. A failure is logged by ref (a host
 * factory's or provider's error can quote credentials or the request) and gives `fallback`'s
 * value instead.
 */
const optionalFollowUp = async <T>({
  context,
  fallback,
  label,
  run,
}: {
  context: {historyId: LogToken | undefined; turnTaskId: LogToken | undefined};
  fallback: () => T | Promise<T>;
  label: string;
  run: () => T | Promise<T>;
}): Promise<T> => {
  try {
    return await run();
  } catch (error: unknown) {
    logFailureRef({context, error, level: "warn", message: `Chat follow-up ${label} failed`});
    return fallback();
  }
};

/**
 * The harness turn finalizer for `/gpt` chats. It runs inside the durable turn, on whichever
 * instance runs it and whether or not a client is attached: it validates (and repairs) a blocks
 * reply and stores it on the turn's own history row, projects the ask the turn waits on, and
 * titles the chat. Each step is idempotent, so a crash while finalizing replays safely.
 *
 * @internal Test seam. Production registers it through `registerChatTurnFinalizer`.
 */
export const createChatTurnFinalizer =
  ({options}: {options: GptRouteOptions}): HarnessTurnFinalizer =>
  async ({
    apiKey,
    conversation,
    finishReason,
    onOutcomeCommit,
    pendingToolCall,
    requiresApiKey,
    turnTaskId,
  }) => {
    if (conversation.agent?.name !== GPT_CHAT_AGENT_NAME) {
      return undefined;
    }
    const conversationId = conversation._id;
    const historyId =
      conversation.historyId ?? (await GptHistory.exists({conversationId}))?._id ?? undefined;
    if (!historyId) {
      return undefined;
    }
    const turnId = String(turnTaskId);
    const reply = await replyTextOf({conversationId, turnTaskId: turnId});
    // A chat started without blocks stays a plain chat, whatever the route says now.
    const uiBlocks =
      conversation.uiBlocks === false ? undefined : resolveUiBlocks(options.uiBlocks);
    const ask =
      finishReason === "client-tool" && pendingToolCall
        ? // The turn that finished waiting on the call is the one that made it.
          askOfPendingCall({askingTurn: turnId, historyId, options, pending: pendingToolCall})
        : undefined;
    // The reply and the ask must land; the follow-up model (repair, title) is optional. A host
    // factory, a repair or a title that fails leaves the reply unrepaired and the chat untitled,
    // logged by ref, never the turn's projection lost (D46).
    const context = {historyId: logToken(String(historyId)), turnTaskId: logToken(turnId)};
    const aiService = await optionalFollowUp<AIService | undefined>({
      context,
      fallback: () => undefined,
      label: "model factory",
      run: () => followUpAiService({apiKey, conversation, options, requiresApiKey}),
    });
    const finalized = await optionalFollowUp({
      context,
      fallback: () =>
        finalizeReply({
          aiService: undefined,
          callbackNames: blockCallbackNames(uiBlocks),
          reply,
          traceOf: () => turnTracePolicyOf({conversationId, turnTaskId: turnId}),
          uiBlocks,
        }),
      label: "block repair",
      run: () =>
        finalizeReply({
          aiService,
          callbackNames: blockCallbackNames(uiBlocks),
          reply,
          traceOf: () => turnTracePolicyOf({conversationId, turnTaskId: turnId}),
          uiBlocks,
        }),
    });
    const title = await optionalFollowUp({
      context,
      fallback: async (): Promise<{generated?: string}> => ({}),
      label: "title",
      run: async () =>
        titleFor({
          aiService,
          apiKey,
          historyId,
          options,
          prompt: await promptOfTurn({conversationId, turnTaskId: turnId}),
          reply,
          traceOf: () => turnTracePolicyOf({conversationId, turnTaskId: turnId}),
        }),
    });
    // Every write the finalizer makes lands in the turn's outcome commit, so it lands with the
    // turn's end or not at all: an abort or a lost lease that fences the turn first (a Stop
    // during repair or titling) leaves the reply as the stop recorded it, no title, and no ask
    // that could not be answered.
    onOutcomeCommit(async ({session}) => {
      await storeReplyText({
        historyId,
        model: conversation.agent?.model?.modelId,
        session,
        stored: finalized.stored,
        turnTaskId: turnId,
      });
      if (title.generated) {
        await GptHistory.updateOne(
          {_id: historyId, title: {$in: [null, ""]}},
          {$set: {title: title.generated}},
          {session}
        );
      }
      if (ask) {
        await writePendingAsk({ask, session});
      }
    });
    const chat: ChatTurnFinalized = {
      ...(ask ? {ask} : {}),
      ...(finalized.blocks ? {blocks: finalized.blocks} : {}),
      shown: finalized.shown,
    };
    return {chat: JSON.parse(JSON.stringify(chat)) as Record<string, unknown>};
  };

/** What a turn adds to its harness start: the prompt versions and the trace fields. */
type TurnSetupOptions = Pick<TurnSetup, "prompts" | "settings" | "trace"> & {
  /** Writes that land with the request's acceptance (a started turn, a queued entry, an answer). */
  acceptWrites: (session: mongoose.ClientSession) => Promise<void>;
};

interface ResumedTurn {
  /** Frames that open the stream: `{askResolved}` and an approval's denied `{toolResult}`. */
  frames: ChatTurnEvent[];
  turn: Awaited<ReturnType<HarnessConversationHandle["answerClientTool"]>>;
}

/**
 * An accepted `files` answer goes through the same checks as on the legacy engine: every `fileId`
 * must be an upload of the caller, and each file must fit the byte cap and match its type. The
 * stored answer holds only each file's metadata and `fileId`; a data URL file is uploaded when
 * storage can, or else kept beside the result (`resultAttachments`), so the answering turn loads
 * the bytes on whichever instance runs it and no later turn sends them again.
 */
const checkedFilesAnswer = async ({
  answer,
  ask,
  conversationId,
  options,
  req,
  userId,
}: {
  answer: AskResponse;
  ask: HarnessAsk;
  conversationId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  req: express.Request;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<{answer: AskResponse; resultAttachments?: HarnessFilePart[]}> => {
  if (ask.kind !== "files" || answer.action !== "accept") {
    return {answer};
  }
  const resolved = await resolveAskFiles({
    fileStorageService: options.fileStorageService,
    files: (answer.content as {files: Parameters<typeof resolveAskFiles>[0]["files"]}).files,
    maxFileSizeBytes: resolveMaxFileSizeBytes(options.asks),
    userId,
  });
  const {attachments, files} = await storeAnswerFiles({
    // A host that turned uploads off gets no file in its storage; the bytes stay in pieces.
    canUpload: await isFileUploadsEnabled(req, options.fileUploadsEnabled),
    conversationId,
    fileStorageService: options.fileStorageService,
    files: resolved,
    userId,
  });
  return {
    answer: storedFilesAnswer(files),
    ...(attachments.length > 0 ? {resultAttachments: attachments} : {}),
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
  req,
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
  req: express.Request;
  requestId: string;
  turnOptions: TurnSetupOptions;
  userId: mongoose.Types.ObjectId | undefined;
}): Promise<ResumedTurn | undefined> => {
  const pending = await loadPendingCall(conversation.document._id);
  if (answer) {
    // An answer that names the turn that asked is for that ask only: a later turn's ask may
    // reuse the call id.
    const pendingAsk = pending
      ? askOfPendingCall({askingTurn: undefined, historyId, options, pending})
      : undefined;
    const ask =
      pendingAsk &&
      isSameAsk(askIdentityFrame(pendingAsk), {
        toolCallId: answer.toolCallId,
        turnTaskId: answer.turnTaskId,
      })
        ? pendingAsk
        : undefined;
    if (!pending || !ask) {
      throw staleAskError();
    }
    assertValidAnswer({ask, response: answer.response});
    const response = answer.response as AskResponse;
    const checked = await checkedFilesAnswer({
      answer: response,
      ask,
      conversationId: conversation.document._id,
      options,
      req,
      userId,
    });
    const result = toolResultOfAnswer({answer: checked.answer, pending});
    const turn = await answerPendingCall({
      conversation,
      pending,
      request: {
        ...turnOptions,
        requestId,
        result,
        ...(checked.resultAttachments ? {resultAttachments: checked.resultAttachments} : {}),
        // The answer's commit settles a client call's ask (the projection), and a turn that
        // fails before any output puts it back. Any other ask is settled in the transaction
        // that starts the turn, before that turn can ask again with a reused id.
        ...(pending.kind === "client"
          ? {}
          : {
              startWrites: (session: mongoose.ClientSession) =>
                clearPendingAsk({
                  historyId,
                  rowStatus: response.action === "cancel" ? "cancelled" : "answered",
                  session,
                  toolCallId: askIdOf(pending),
                }),
            }),
        toolCallId: pending.toolCallId,
      },
    });
    const denied = result as {approved?: boolean; reason?: string};
    return {
      frames: [
        {askResolved: {action: response.action, ...askIdentityFrame(ask)}},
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
        startWrites: (session: mongoose.ClientSession) =>
          clearPendingAsk({
            historyId,
            rowStatus: "cancelled",
            session,
            toolCallId: askIdOf(pending),
          }),
        toolCallId: pending.toolCallId,
      },
    });
    return {
      frames: [
        {
          askResolved: {
            action: "cancel",
            ...askIdentityFrame(
              askIdentityOf({
                historyId,
                toolCallId: askIdOf(pending),
                turnTaskId: pending.turnTaskId,
              })
            ),
          },
        },
      ],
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

/**
 * The ask a queued turn cancelled with `user_sent_message` when it started, if any, named by the
 * turn that asked it: the turn of the latest call with its id before the cancel.
 */
const settledAskOf = async ({
  conversationId,
  historyId,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  turnTaskId: string;
}): Promise<AskIdentity | undefined> => {
  const messages = registerHarnessMessage();
  const [settled] = await messages
    .find({
      conversationId,
      "parts.output.reason": "user_sent_message",
      role: "tool",
      turnTaskId,
    })
    .sort({seq: 1})
    .select({seq: 1, toolCallId: 1})
    .limit(1)
    .lean();
  if (!settled?.toolCallId) {
    return undefined;
  }
  const [call] = await messages
    .find({
      conversationId,
      "parts.toolCallId": settled.toolCallId,
      role: "assistant",
      seq: {$lt: settled.seq},
    })
    .sort({seq: -1})
    .select({turnTaskId: 1})
    .limit(1)
    .lean();
  return askIdentityOf({
    historyId,
    toolCallId: settled.toolCallId,
    turnTaskId: call?.turnTaskId,
  });
};

/** `answerClientTool`, with a lost race reported as the 409 for an ask that is no longer pending. */
const answerPendingCall = async ({
  conversation,
  pending,
  request,
}: {
  conversation: HarnessConversationHandle;
  pending: NonNullable<Awaited<ReturnType<typeof loadPendingCall>>>;
  request: Parameters<HarnessConversationHandle["answerClientTool"]>[0] &
    Pick<TurnSetupOptions, "acceptWrites">;
}): Promise<ResumedTurn["turn"]> => {
  const {acceptWrites, startWrites, ...answer} = request;
  try {
    // Bound to the call that was read and checked: a later turn's call that reuses its id is
    // never consumed in its place.
    return await conversation.answerClientTool({
      ...answer,
      // The answer is accepted in the transaction that claims the call and starts its turn.
      startWrites: async (session: mongoose.ClientSession): Promise<void> => {
        await startWrites?.(session);
        await acceptWrites(session);
      },
      turnTaskId: pending.turnTaskId ? String(pending.turnTaskId) : null,
    });
  } catch (error: unknown) {
    if (
      request.content === undefined &&
      isAPIError(error) &&
      error.code === HARNESS_ERRORS.clientToolNotPending.code
    ) {
      throw staleAskError();
    }
    throw error;
  }
};

/**
 * Streams the turn `turnTaskId` from its `turnStarted` event: `{started}`, then the frames each of
 * its events makes, then how it ended, each with an `id:` line holding the event's seq.
 */
const streamTurn = async ({
  conversationId,
  historyId,
  isClosed,
  isHoldingText,
  isView,
  options,
  ownerId,
  sentRequestId,
  sink,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isClosed: () => boolean;
  isHoldingText: boolean;
  isView: boolean;
  options: GptRouteOptions;
  ownerId: mongoose.Types.ObjectId | undefined;
  sentRequestId: string | undefined;
  sink: ChatTurnSink;
  turnTaskId: string;
}): Promise<void> => {
  const historyIdText = String(historyId);
  const events = registerHarnessEvent();
  const [startedEvent] = await events
    .find({streamId: conversationId, taskId: turnTaskId, type: HARNESS_EVENT_TYPES.turnStarted})
    .select({seq: 1})
    .limit(1)
    .lean();
  sink.emit(
    {
      historyId: historyIdText,
      ...(sentRequestId ? {requestId: sentRequestId} : {}),
      started: true,
      streamId: turnTaskId,
    },
    startedEvent ? {id: startedEvent.seq} : undefined
  );
  const tracker = isView
    ? createViewTracker({
        conversationId,
        fileStorageService: options.fileStorageService,
        historyId,
        write: (frame, meta) => sink.emit(frame, meta),
      })
    : undefined;
  tracker?.markBusy(turnTaskId);
  await tracker?.send(startedEvent ? {id: startedEvent.seq} : undefined);
  // Every frame the turn sends also updates the view.
  const emit: ChatTurnSink["emit"] = (frame, meta) => {
    tracker?.apply(frame);
    sink.emit(frame, meta);
  };
  /** Sends a turn's ending in its fixed slots, numbering an empty one without a frame. */
  const emitEnding = ({frames, seq}: {frames: ChatTurnEvent[]; seq: number}): void => {
    for (const frame of endingSlots(frames)) {
      if (frame) {
        emit(frame, {id: seq});
      } else {
        sink.skipId?.(seq);
      }
    }
  };

  let cursor = startedEvent?.seq ?? 0;
  const state: TurnFrameState = {isHoldingText, sentText: ""};
  const waiter = await createEventWaiter(conversationId);
  try {
    while (!isClosed()) {
      const page = await events
        .find({seq: {$gt: cursor}, streamId: conversationId})
        .sort({seq: 1})
        .limit(EVENT_PAGE_SIZE)
        .lean();
      for (const event of page) {
        cursor = event.seq;
        const payload = (event.payload ?? {}) as TurnEventPayload;
        if (turnTaskIdOfEvent(payload) !== turnTaskId) {
          continue;
        }
        const frames = await signFrames({
          conversationId,
          fileStorageService: options.fileStorageService,
          frames: framesOfEvent({event, state}),
          ownerId,
        });
        for (const frame of frames) {
          emit(frame, {id: event.seq});
        }
        if (event.type !== HARNESS_EVENT_TYPES.turnFinished) {
          continue;
        }
        // An aborted turn keeps the partial reply the interrupt saved on the history.
        if (payload.status === "aborted") {
          const ending = await interruptedTurnFrames({
            conversationId,
            sentText: state.sentText,
            turnTaskId,
          });
          emitEnding({frames: ending, seq: event.seq});
          await tracker?.sendTurnEnd({id: event.seq});
          emit({done: true, historyId: historyIdText}, {id: event.seq});
          return;
        }
        const finished = await finishedTurnFrames({
          conversationId,
          historyId,
          isHoldingText,
          options,
          payload,
          sentText: state.sentText,
          turnTaskId,
        });
        emitEnding({frames: finished.frames, seq: event.seq});
        const {pendingAsk, title} = finished;
        await tracker?.sendTurnEnd({id: event.seq});
        emit(
          {
            done: true,
            historyId: historyIdText,
            ...(pendingAsk ? {pendingAsk: askIdentityFrame(pendingAsk)} : {}),
            ...(title ? {title} : {}),
          },
          {id: event.seq}
        );
        return;
      }
      if (page.length === 0) {
        await waiter.wait();
      }
    }
  } finally {
    waiter.close();
  }
};

/**
 * `/gpt/prompt` on the durable harness for a text turn: submit the prompt, then turn the
 * conversation's event log into the SSE frames the legacy engine sends (`started`, `text`,
 * `done`), each with an `id:` line holding the event's seq. `isClosed` reports a client
 * that left; the turn keeps running on the harness either way.
 */
/**
 * A project a prompt or an answer names on a chat that has none becomes the chat's, once its turn
 * is accepted, so the turns after it keep the project's context, as on the legacy engine. A chat
 * that already has a project keeps it.
 */
const attachFirstProject = async ({
  body,
  historyId,
  session,
}: {
  body: Record<string, unknown>;
  historyId: mongoose.Types.ObjectId;
  /** The transaction that accepts the prompt or answer: the project lands with it (D58). */
  session: mongoose.ClientSession;
}): Promise<void> => {
  const {projectId} = body;
  if (typeof projectId !== "string" || !mongoose.isValidObjectId(projectId)) {
    return;
  }
  await GptHistory.updateOne(
    {_id: historyId, $or: [{projectId: {$exists: false}}, {projectId: null}]},
    {$set: {projectId}},
    {session}
  );
};

/** Errors of requests the durable engine refused: they failed before the turn was accepted. */
const refusedErrors = new WeakSet<object>();

/**
 * Whether `error` ended a `/gpt/prompt` request before the durable engine accepted its turn
 * (started or queued it): nothing of the prompt was recorded, so a client must not resume or
 * wait for it. An error after acceptance is a turn that ran and failed.
 */
export const isRefusedBeforeAcceptance = (error: unknown): boolean =>
  typeof error === "object" && error !== null && refusedErrors.has(error);

export const runHarnessChatTurn = async (args: HarnessChatTurnArgs): Promise<void> => {
  const claim: ClaimState = {isAccepted: false};
  // Every `{error}` the turn sends says whether the server had accepted the prompt by then (D83),
  // so a client never infers it from the frames around it.
  const sink: ChatTurnSink = {
    ...args.sink,
    emit: (frame, meta) => {
      if ("error" in frame && typeof frame.refused !== "boolean") {
        args.sink.emit({...frame, refused: !claim.isAccepted}, meta);
        return;
      }
      args.sink.emit(frame, meta);
    },
  };
  try {
    await runClaimedChatTurn({...args, claim, sink});
  } catch (error: unknown) {
    // The one place a failed request's acceptance is decided (D83, D84): what its conversation
    // committed, not which step threw or what a call returned. A prompt or answer that was
    // started or queued before a later step threw (resolving the waiting call, a retry's Send now
    // stop, the submit) is a turn accepted and then failed: its error says refused false and its
    // claim answers a retry.
    if (!claim.isAccepted && claim.recordedOn && (await isRequestRecorded(claim.recordedOn))) {
      claim.isAccepted = true;
    }
    // A request that failed before its turn was accepted leaves no chat of its own behind and
    // frees its id for a retry.
    if (!claim.isAccepted) {
      await claim.discard?.();
      await claim.release?.();
    }
    // The route logs and returns what it catches, so no caller key may be in it.
    const redacted = redactCredential(error, [args.req.header("x-ai-api-key"), claim.heldApiKey]);
    if (!claim.isAccepted && typeof redacted === "object" && redacted !== null) {
      refusedErrors.add(redacted);
    }
    throw redacted;
  } finally {
    // Accepted, the request's turn or queue entry answers a retry; failed, it was released.
    claim.stop?.();
  }
};

interface HarnessChatTurnArgs {
  body: Record<string, unknown>;
  credentials: ConversationCredentials;
  isClosed: () => boolean;
  options: GptRouteOptions;
  req: express.Request;
  sink: ChatTurnSink;
}

/** The request's claim on its `x-request-id`, and whether its turn was accepted (started or queued). */
interface ClaimState {
  /** Undoes the chat this request created, when its prompt turns out not to be accepted. */
  discard?: () => Promise<void>;
  /** The key an earlier request of the chat left in this process, once it is looked up. */
  heldApiKey?: string;
  isAccepted: boolean;
  /**
   * Where the request's prompt or answer is recorded, once its conversation is known: a request
   * that fails is accepted when that conversation committed it, whichever step threw (D84).
   */
  recordedOn?: {conversationId: mongoose.Types.ObjectId; requestId: string};
  release?: () => Promise<void>;
  /** Stops keeping the request's claim alive, once the request is done with it. */
  stop?: () => void;
}

const MODEL_NOT_AVAILABLE = "model is not available";

/**
 * A requested `model` the app does not allow, or its resolver cannot build, is a 400 before
 * anything is saved: stored on the conversation, it would fail this turn and every later one.
 */
const assertModelAvailable = ({
  apiKey,
  body,
  options,
}: {
  apiKey?: string;
  body: Record<string, unknown>;
  options: GptRouteOptions;
}): void => {
  if (body.model === undefined || body.model === null || body.model === "") {
    return;
  }
  const refuse = (detail: string): never => {
    throw chatError({detail, status: 400, title: MODEL_NOT_AVAILABLE});
  };
  if (typeof body.model !== "string") {
    refuse(publicDetail("model must be a string"));
  }
  const modelId = body.model as string;
  if (options.isModelAllowed && !options.isModelAllowed(modelId)) {
    // The id is the caller's text, and an error's detail is logged: it is never repeated there.
    refuse(publicDetail("The selected model is not allowed."));
  }
  const harness = options.harness;
  const agent = harness?.agent(GPT_CHAT_AGENT_NAME);
  if (!harness || !agent) {
    return;
  }
  try {
    harness.resolveModel(
      {modelId, provider: agent.model.provider},
      // No conversation is loaded yet, so the check names none.
      {conversationId: "", ...(apiKey ? {apiKey, requiresApiKey: true} : {})}
    );
  } catch {
    refuse(publicDetail("The selected model could not be resolved."));
  }
};

const runClaimedChatTurn = async ({
  body,
  claim,
  credentials,
  isClosed,
  options,
  req,
  sink,
}: HarnessChatTurnArgs & {claim: ClaimState}): Promise<void> => {
  const isView = req.header(CHAT_VIEW_HEADER) === "1";
  const settings = parseTurnSettings({body, req});
  const {answer, prompt} = assertSupportedBody({body, options});
  const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
  // Only a prompt may start a chat under an id the client minted. An answer names a chat that
  // must exist already, so an unknown id is a 404 before any claim, key or conversation is written.
  if (answer !== undefined && body.historyId !== undefined) {
    await loadHistory({
      createIfMissing: false,
      historyId: body.historyId,
      projectId: undefined,
      userId,
    });
  }
  const apiKey = req.header("x-ai-api-key") || undefined;
  const held = apiKey
    ? {hasConversation: false}
    : await heldApiKey({body, credentials, options, userId});
  claim.heldApiKey = held.apiKey;
  // The requested model is checked before any model factory sees it, so a model the app does
  // not allow (or one that is not a string) is a 400, never a factory's 500.
  assertModelAvailable({apiKey: apiKey ?? held.apiKey, body, options});
  const aiService = resolveAiService(req, options, body.model as string | undefined, held.apiKey);
  if (!aiService) {
    // Demo mode answers only a request the durable engine would accept (D7): another user's
    // history is a 403, a deleted one (or an unknown one an answer names) a 404, even with no
    // model factory to read the history for a held key.
    await loadHistory({
      createIfMissing: answer === undefined,
      historyId: body.historyId,
      projectId: undefined,
      userId,
    });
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
  // An unknown `/name` skill is a 400 before anything is saved or uploaded. The conversation's
  // own model decides the turn's skills later; a new chat runs on the requested or agent model.
  await resolveTurnSkills({
    isEnabled: options.skills === true,
    prompt,
    supportsTools: !isImageOutputModel(
      (typeof body.model === "string" && body.model) ||
        options.harness?.agent(GPT_CHAT_AGENT_NAME)?.model.modelId
    ),
    userId,
  });
  const sentRequestId = req.header("x-request-id") || undefined;
  const requestId = sentRequestId ?? randomUUID();
  // A retry of a request (the same `x-request-id`), or one that overlaps it, joins the turn that
  // request starts. It repeats none of the request's effects: no upload, no key change, no
  // interrupt (a repeated Send now would otherwise abort the turn it started) and no ask answer.
  // The claim is taken before any of them, so two overlapping copies never both run them.
  const claimed = sentRequestId
    ? await claimChatRequest({
        historyId: body.historyId,
        isClosed,
        // A retry of a queued prompt acknowledges it again: the first acknowledgement may have
        // been lost, and a later Send now must not wait behind this request's turn (D6, D54). A
        // Send now's stop was recorded with its acceptance, so the retry makes it in case the
        // first request died before it could; stopping a turn that already ended does nothing (D64).
        onQueued: async ({conversationId: queuedOn, stopTurnTaskId}): Promise<void> => {
          // Found in the queue, the prompt is accepted, whatever the stop below does.
          claim.isAccepted = true;
          const queuedHistoryId = new mongoose.Types.ObjectId(String(body.historyId));
          sink.open();
          sink.emit({
            historyId: queuedHistoryId.toHexString(),
            queued: true,
            requestId: sentRequestId,
          });
          if (stopTurnTaskId && options.harness) {
            await interruptConversation({
              conversationId: queuedOn,
              harness: options.harness,
              historyId: queuedHistoryId,
              turnTaskId: stopTurnTaskId,
              userId,
              waitMs: options.interruptWaitMs,
            });
          }
        },
        requestId: sentRequestId,
        userId,
      })
    : undefined;
  if (claimed?.kind === "closed") {
    return;
  }
  if (claimed?.kind === "join") {
    claim.isAccepted = true;
    sink.open();
    const joined = await registerHarnessConversation()
      .findById(claimed.conversationId)
      .select({userId: 1})
      .lean();
    await streamTurn({
      conversationId: claimed.conversationId,
      historyId: claimed.historyId,
      isClosed,
      isHoldingText: await isHoldingStreamText({
        conversationId: claimed.conversationId,
        isRouteBlocks: resolveUiBlocks(options.uiBlocks) !== undefined,
      }),
      isView,
      options,
      ownerId: joined?.userId ?? undefined,
      sentRequestId,
      sink,
      turnTaskId: claimed.turnTaskId,
    });
    return;
  }
  claim.release = claimed?.release;
  claim.stop = claimed?.stop;
  const attachments = await prepareAttachments({body, options, req, userId});
  const {conversation, historyId, isNew} = await resolveChat({body, options, userId});
  const conversationId = conversation.document._id;
  claim.recordedOn = {conversationId, requestId};
  // A request whose claim a retry took over while it prepared (its process stalled past the
  // claim's heartbeat) stops here: the retry uploads, binds the key and starts the turn in its
  // place, so this one leaves no key and no uploaded file behind.
  if (claimed?.kind === "first" && !(await claimed.isHeld())) {
    await discardUploads({attachments, options});
    throw chatError({
      code: "request-taken-over",
      status: 409,
      title: "A retry of this request took it over",
    });
  }
  // The turn this request starts (now or from the queue) keeps the key it came with.
  const turnKey = apiKey ?? held.apiKey;
  if (turnKey) {
    credentials.bindRequest({apiKey: turnKey, conversationId: String(conversationId), requestId});
  }
  if (apiKey) {
    credentials.set({apiKey, conversationId: String(conversationId)});
  }
  // Sync-enabled models are soft-deleted. A chat whose id the client minted is kept live and
  // empty: the client retries or resumes with that id, and a soft-deleted id is a 404.
  claim.discard = async (): Promise<void> => {
    if (isNew && !body.historyId) {
      await GptHistory.updateOne({_id: historyId}, {$set: {deleted: true}});
      await registerHarnessConversation().deleteOne({_id: conversationId});
    }
  };
  // The model picker names a model on every prompt: the turn it starts (now or from the queue)
  // runs on it, and so does every later turn until a prompt names another.
  const requestedModel = typeof body.model === "string" && body.model ? body.model : undefined;
  const setup: TurnSetup = await setupTurn({
    aiService,
    body,
    historyId,
    modelId: requestedModel ?? conversation.document.agent?.model?.modelId,
    options,
    req,
    settings,
    userId,
  });
  const turnOptions: TurnSetupOptions = {
    // A project the request names becomes the chat's in the transaction that accepts it, so a
    // queued prompt's project is stored before `{queued}` is sent, and survives a process exit.
    acceptWrites: (session) => attachFirstProject({body, historyId, session}),
    prompts: setup.prompts,
    // The key itself stays in this process. The flag, written when this request's turn starts
    // (never while an earlier turn still runs), lets a runner without the key fail the turn.
    settings: {
      ...setup.settings,
      ...(apiKey ? {requiresApiKey: true} : {}),
      ...(requestedModel ? {modelId: requestedModel} : {}),
    },
    trace: setup.trace,
  };
  // With uiBlocks the reply is one document, sent after validation, so no draft is painted.
  const isHoldingText = await isHoldingStreamText({
    conversationId: conversation.document._id,
    isRouteBlocks: setup.uiBlocks !== undefined,
  });

  // An answer or a prompt first resolves the call the conversation waits on. That starts the
  // turn before the headers go out, so a stale or invalid answer is a status code, not a frame.
  const resumed = await resumePendingCall({
    answer,
    attachments,
    conversation,
    historyId,
    options,
    prompt,
    req,
    requestId,
    turnOptions,
    userId,
  });

  // Headers go out before the submit, so a commit that fails ends the stream with `{error}`.
  sink.open();
  for (const frame of resumed?.frames ?? []) {
    sink.emit(frame);
  }
  // A prompt sent while a turn runs queues behind it; its stream attaches when it starts.
  const startedId = resumed
    ? String(resumed.turn._id)
    : await submitOrQueue({
        conversation,
        isClosed,
        // The client learns at once that its prompt is accepted and waiting, so a later Send
        // now is not held behind it (D6).
        onQueued: () => {
          // Told it is queued, the client counts the prompt accepted, so a later failure (the
          // wait for its turn) says refused false and keeps the claim, as the retry path does.
          claim.isAccepted = true;
          sink.emit({historyId: String(historyId), queued: true, requestId});
        },
        // Send now: the prompt takes the head of the queue, then the running turn stops
        // (keeping its partial reply), so this prompt's turn is the one that starts next.
        ...(body.interrupt === true && !isNew && options.harness
          ? {
              stopRunningTurn: async (running: string): Promise<void> => {
                await interruptConversation({
                  conversationId,
                  harness: options.harness as Harness,
                  historyId,
                  turnTaskId: running,
                  userId,
                  waitMs: options.interruptWaitMs,
                });
              },
            }
          : {}),
        submit: {...turnOptions, attachments, content: prompt ?? "", requestId},
      });
  // Started, or queued behind the running turn: a retry now finds it and joins.
  claim.isAccepted = true;
  if (!startedId) {
    if (!isClosed()) {
      // The requester still waits, so its prompt was dropped from the queue (its chat was
      // deleted): it hears so, instead of a stream that ends with no reply and no `{done}`.
      throw promptDroppedError();
    }
    return;
  }
  const turnTaskId = startedId;
  // A queued prompt that started while the previous turn waited on an ask settled that ask
  // (the projection cleared it from the history in the same commit).
  const staleAsk = resumed
    ? undefined
    : await settledAskOf({conversationId, historyId, turnTaskId});
  if (staleAsk) {
    sink.emit({askResolved: {action: "cancel", ...askIdentityFrame(staleAsk)}});
  }
  await streamTurn({
    conversationId,
    historyId,
    isClosed,
    isHoldingText,
    isView,
    options,
    ownerId: conversation.document.userId,
    sentRequestId,
    sink,
    turnTaskId,
  });
};

/** The refusal a queued prompt gets when its chat is deleted before it starts. */
const promptDroppedError = (): APIError =>
  chatError({
    code: "prompt-dropped",
    detail: publicDetail(
      "The chat was deleted while the prompt waited in its queue, so it never started."
    ),
    disableExternalErrorTracking: true,
    status: 409,
    title: "The prompt was dropped before it started",
  });

/** The frames that end a finished turn's stream, and what its `{done}` frame carries. */
export interface FinishedTurnFrames {
  frames: ChatTurnEvent[];
  /** The ask the turn ends waiting on: `{done}` sends it through `askIdentityFrame`. */
  pendingAsk?: AskIdentity;
  title?: string;
}

/**
 * How every stream of a turn ends, the same on the POST stream and on resume: the reply the turn
 * finalized (the shown text, which a blocks reply's client renders), then `{error}`, `{ask}` and
 * `{blocks}`. The turn finalized itself before it finished, so this only reads what it stored.
 * `sentText` is the text the client already shows: the rest is appended when the reply extends
 * it, and otherwise the reply replaces it.
 */
export const finishedTurnFrames = async ({
  conversationId,
  historyId,
  isHoldingText,
  options,
  payload,
  sentText,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  isHoldingText: boolean;
  options: GptRouteOptions;
  payload: TurnEventPayload;
  sentText: string;
  turnTaskId: string;
}): Promise<FinishedTurnFrames> => {
  const chat = chatFinalizedOf(payload);
  // A turn that ended unfinalized (it failed) shows its raw reply only when nothing holds it.
  const shown =
    chat?.shown ??
    publicReplyText({
      text: await replyTextOf({conversationId, turnTaskId}),
      uiBlocks: await conversationUiBlocksOf({conversationId}),
    });
  const frames: ChatTurnEvent[] = [];
  // A turn whose only text sat beside a tool call ends with an empty reply, which replaces the
  // text it streamed.
  // The reply is stored trimmed; text that only differs by its surrounding whitespace needs no
  // frame.
  const isSentAlready = shown === sentText || (!isHoldingText && shown === sentText.trim());
  if (!isSentAlready && (shown || !isHoldingText)) {
    if (isHoldingText) {
      frames.push({text: shown});
    } else if (shown.startsWith(sentText)) {
      frames.push({text: shown.slice(sentText.length)});
    } else {
      frames.push({replace: "text", text: shown});
    }
  }
  if (payload.status === "failed") {
    frames.push({error: payload.outcome?.error ?? "The reply failed"});
  }
  // A failed turn that put its answered ask back waits on that ask again. Which ask that is comes
  // from the turn itself, not the chat's current one, so a replay after a later turn asks
  // something else (or after the ask is answered) ends as the turn's own stream ended.
  // The ask names the turn that asked: this turn for its own ask, and for an ask a failed answer
  // put back, the turn that first asked it (unknown for a migrated call, so then none), never the
  // failed answering turn, whose id the answer check would refuse.
  const isRestored = !chat?.ask && payload.status === "failed";
  // A finalized ask stored before asks carried their identity names neither chat nor turn: it
  // is this turn's own.
  const pendingAsk: HarnessAsk | undefined = chat?.ask
    ? {
        ...chat.ask,
        historyId: String(historyId),
        turnTaskId: chat.ask.turnTaskId ?? turnTaskId,
      }
    : isRestored
      ? await restoredAskOf({conversationId, historyId, options, turnTaskId})
      : payload.outcome?.result?.finishReason === "client-tool"
        ? await pendingAskOf({conversationId, historyId, options, turnTaskId})
        : undefined;
  if (pendingAsk) {
    frames.push({ask: pendingAsk, historyId: String(historyId)});
  }
  if (chat?.blocks) {
    frames.push({blocks: chat.blocks});
  }
  // The title the history has once the turn committed: the one the finalizer generated, or the
  // user's when a rename landed first (the generated one is written only to an untitled chat).
  const title =
    (await GptHistory.findById(historyId).select({title: 1}).lean())?.title ?? undefined;
  return {
    frames,
    ...(pendingAsk ? {pendingAsk} : {}),
    ...(title ? {title} : {}),
  };
};

/**
 * The ask a finished turn waits on, for a turn the chat finalizer did not finish (it failed):
 * read from the conversation's pending call, without writing anything.
 */
const pendingAskOf = async ({
  conversationId,
  historyId,
  options,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  /** The turn that ended waiting on the call, which made it. */
  turnTaskId: string;
}): Promise<HarnessAsk | undefined> => {
  const pending = await loadPendingCall(conversationId);
  return pending
    ? askOfPendingCall({askingTurn: turnTaskId, historyId, options, pending})
    : undefined;
};

/**
 * The ask a failed turn put back: the call its answer settled (`input.answered`), when the turn
 * made no assistant message, which is when the failure commit restores it. Read from the turn's
 * own records, so it does not change when later turns ask or answer.
 */
const restoredAskOf = async ({
  conversationId,
  historyId,
  options,
  turnTaskId,
}: {
  conversationId: mongoose.Types.ObjectId;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  turnTaskId: string;
}): Promise<HarnessAsk | undefined> => {
  const turn = await registerHarnessTask().findById(turnTaskId).select({input: 1}).lean();
  const answered = (turn?.input as {answered?: HarnessPendingToolCall} | undefined)?.answered;
  if (!answered) {
    return undefined;
  }
  const hasOutput = await registerHarnessMessage().exists({
    conversationId,
    role: "assistant",
    turnTaskId,
  });
  // The failed answering turn did not ask: the ask names the turn that first asked it, if known.
  return hasOutput
    ? undefined
    : askOfPendingCall({askingTurn: undefined, historyId, options, pending: answered});
};

/** Harnesses that already finalize chat turns; the first route options registered win. */
const finalizingHarnesses = new WeakSet<NonNullable<GptRouteOptions["harness"]>>();

/**
 * Makes `harness` finish every `/gpt` chat turn itself (`createChatTurnFinalizer`) and load the
 * stored files its model requests reference (`createChatModelInputLoader`). Called by
 * `addGptRoutes`; a harness serves one set of chat routes, so a second call is a no-op.
 */
export const registerChatTurnFinalizer = ({
  credentials,
  harness,
  options,
}: {
  credentials: ConversationCredentials;
  harness: NonNullable<GptRouteOptions["harness"]>;
  options: GptRouteOptions;
}): void => {
  if (finalizingHarnesses.has(harness)) {
    return;
  }
  finalizingHarnesses.add(harness);
  harness.addModelInputLoader(createChatModelInputLoader(options));
  // Every model call on a keyed chat uses the key bound to the request of the turn it belongs to
  // (`turnKeyBinding`), so a later request's key never changes it. Work no submitted turn can be
  // found for gets no key (it fails as missing), never the chat's latest one.
  harness.addApiKeySource(({conversationId, requestId}) =>
    requestId ? credentials.getForRequest({conversationId, requestId}) : undefined
  );
  harness.addTurnFinalizer(createChatTurnFinalizer({options}));
  harness.addTurnAbortHandler(finalizeAbortedChatTurn);
  harness.addAnswerRestoreWriter(createAnswerRestoreWriter({options}));
  // Abandoned chat deletes, those an instance without a harness left for one included, are
  // finished from the runner's heartbeat, whatever traffic this instance takes (D85). Its own
  // options object is its own once-a-minute throttle, apart from the one deletes start.
  const heartbeatChat = {
    conversationCredentials: credentials,
    harness,
    interruptWaitMs: options.interruptWaitMs,
  };
  harness.addRecoverySweep(() => finishAbandonedChatDeletes({chat: heartbeatChat}));
};

/**
 * Puts a chat's ask back when the turn its answer started failed before any output, in the
 * failure commit: the answer's result row leaves the history, the ask's row is pending again,
 * and the history waits on the ask, so the user can answer it again.
 *
 * @internal Test seam. Production registers it through `registerChatTurnFinalizer`.
 */
export const createAnswerRestoreWriter =
  ({options}: {options: GptRouteOptions}): HarnessAnswerRestoreWriter =>
  async ({conversationId, pending, session}) => {
    const history = await GptHistory.exists({conversationId}).session(session);
    if (!history) {
      return;
    }
    const {toolCallId} = pending;
    // Only the answer's own rows change: the last result row for the call (the answer, which no
    // output followed) and the last row of its ask. A provider can reuse a call id, so an earlier
    // turn's result or ask with the same id stays as it is (D40).
    const current = await GptHistory.findById(history._id)
      .select({prompts: 1})
      .session(session)
      .lean();
    const rows = current?.prompts ?? [];
    const resultIndex = rows.findLastIndex(
      (row) => row.type === "tool-result" && row.toolCallId === toolCallId
    );
    if (resultIndex >= 0) {
      await GptHistory.updateOne(
        {_id: history._id, [`prompts.${resultIndex}.toolCallId`]: toolCallId},
        {$unset: {[`prompts.${resultIndex}`]: 1}},
        {session}
      );
      await GptHistory.updateOne({_id: history._id}, {$pull: {prompts: null}}, {session});
    }
    const askIndex = rows.findLastIndex(
      (row, index) =>
        row.type === "tool-call" &&
        row.toolCallId === askIdOf(pending) &&
        (resultIndex < 0 || index < resultIndex)
    );
    const askStatus = rows[askIndex]?.ask?.status;
    if (askIndex >= 0 && (askStatus === "answered" || askStatus === "cancelled")) {
      // The result row before it, if any, was removed, so the ask's index is unchanged.
      await GptHistory.updateOne(
        {_id: history._id, [`prompts.${askIndex}.toolCallId`]: askIdOf(pending)},
        {$set: {[`prompts.${askIndex}.ask.status`]: "pending"}},
        {session}
      );
    }
    // A restored ask keeps the turn that first asked it, never the failed answering turn.
    const ask = askOfPendingCall({askingTurn: undefined, historyId: history._id, options, pending});
    if (ask) {
      await writePendingAsk({ask, session});
    }
  };

/**
 * Records what an aborted chat turn streamed (and cancels its open tool calls) before the abort
 * frees the conversation, so a queued turn that starts next sees the interrupted reply.
 */
const finalizeAbortedChatTurn: HarnessTurnAbortHandler = async ({conversationId, turnTaskId}) => {
  const conversation = await registerHarnessConversation()
    .findById(conversationId)
    .select({agent: 1, historyId: 1})
    .lean();
  if (!conversation?.historyId || conversation.agent?.name !== GPT_CHAT_AGENT_NAME) {
    return;
  }
  await finalizeInterruptedTurn({
    conversationId: new mongoose.Types.ObjectId(conversationId),
    historyId: conversation.historyId,
    turnTaskId,
  });
};

/**
 * A title generated after the first reply of an untitled chat. Nothing is written here: the
 * finalizer saves `generated` in the turn's outcome commit, only while the chat has no title, and
 * the stream reports whatever title the history has once that commit lands.
 */
const titleFor = async ({
  aiService,
  apiKey,
  historyId,
  options,
  prompt,
  reply,
  traceOf,
}: {
  aiService: AIService | undefined;
  apiKey: string | undefined;
  historyId: mongoose.Types.ObjectId;
  options: GptRouteOptions;
  prompt: string;
  reply: string;
  /** The turn's trace policy, read only when a title is generated. */
  traceOf: () => Promise<TurnTracePolicy>;
}): Promise<{generated?: string}> => {
  const history = await GptHistory.findById(historyId).select({title: 1}).lean();
  if (!history || history.title || !aiService || !reply) {
    return {};
  }
  const generated = await generateTitle(prompt, reply, aiService, options, apiKey, await traceOf());
  return generated ? {generated} : {};
};
