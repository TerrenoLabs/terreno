import {randomUUID} from "node:crypto";
import {APIError} from "@terreno/api";
import type express from "express";
import {Duration} from "luxon";
import mongoose from "mongoose";

import type {HarnessConversationHandle} from "../harness/harness";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {migrateGptHistory} from "../migrations/gptHistoryToHarness";
import {GptHistory} from "../models/gptHistory";
import type {GptRouteOptions} from "../types";
import {GPT_CHAT_AGENT_NAME, HARNESS_EVENT_TYPES, type HarnessFilePart} from "../types/harness";
import {
  buildAttachmentParts,
  type ChatTurnEvent,
  type ChatTurnSink,
  generateTitle,
  loadHistory,
  resolveAiService,
  saveTitle,
  validateAttachments,
} from "./chatTurn";
import {assertFileUploadsEnabled} from "./fileUploadsGate";

export {GPT_CHAT_AGENT_NAME};

const EVENT_POLL_INTERVAL = Duration.fromObject({milliseconds: 40});
const EVENT_PAGE_SIZE = 200;

const sleep = (duration: Duration): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, duration.toMillis());
  });

interface TurnEventPayload {
  args?: unknown;
  outcome?: {error?: string; result?: {value?: unknown}; status?: string};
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
const mediaFramesOf = (value: unknown): ChatTurnEvent[] => {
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
const linkHistory = async ({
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
const migrateOnDemand = async ({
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
  const existing = body.historyId
    ? await loadHistory({historyId: body.historyId, projectId: body.projectId, userId})
    : undefined;
  const existingConversationId = existing?.get("conversationId") as
    | mongoose.Types.ObjectId
    | undefined;
  if (existing && existingConversationId) {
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
  const newHistoryId = existing?._id ?? new mongoose.Types.ObjectId();
  const conversation = await harness.createConversation({
    agent,
    historyId: newHistoryId,
    ...(modelId ? {model: {modelId, provider: agent.model.provider}} : {}),
    userId,
  });
  if (existing) {
    await GptHistory.updateOne({_id: existing._id}, {$set: {conversationId: conversation.id}});
    return {conversation, historyId: existing._id, isNew: false};
  }
  const created = await GptHistory.create({
    _id: newHistoryId,
    conversationId: conversation.id,
    prompts: [],
    userId,
    ...(typeof body.projectId === "string" && body.projectId ? {projectId: body.projectId} : {}),
  });
  return {conversation, historyId: created._id, isNew: true};
};

const hasAttachments = (body: Record<string, unknown>): boolean =>
  Array.isArray(body.attachments) && body.attachments.length > 0;

const assertSupportedBody = (body: Record<string, unknown>): string => {
  if (body.askResponse !== undefined && hasAttachments(body)) {
    throw new APIError({status: 400, title: "attachments cannot be sent with askResponse"});
  }
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw new APIError({status: 400, title: "prompt is required"});
  }
  const unsupported = ["askResponse", "interrupt"].filter((field) => body[field] !== undefined);
  if (unsupported.length > 0) {
    throw new APIError({
      detail: `${unsupported.join(", ")} not supported on the durable engine yet.`,
      status: 400,
      title: "Unsupported on the durable engine",
    });
  }
  return body.prompt;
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
  return messages
    .flatMap((message) => message.parts)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
};

/**
 * `/gpt/prompt` on the durable harness for a text turn: submit the prompt, then turn the
 * conversation's event log into the SSE frames the legacy engine sends (`started`, `text`,
 * `done`), each with an `id:` line holding the event's seq. `isClosed` reports a client
 * that left; the turn keeps running on the harness either way.
 */
export const runHarnessChatTurn = async ({
  body,
  isClosed,
  options,
  req,
  sink,
}: {
  body: Record<string, unknown>;
  isClosed: () => boolean;
  options: GptRouteOptions;
  req: express.Request;
  sink: ChatTurnSink;
}): Promise<void> => {
  const prompt = assertSupportedBody(body);
  const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
  const aiService = resolveAiService(req, options, body.model as string | undefined);
  const attachments = await prepareAttachments({body, options, req, userId});
  const {conversation, historyId, isNew} = await resolveChat({body, options, userId});
  const conversationId = conversation.document._id;
  const historyIdText = String(historyId);
  const requestId = req.header("x-request-id") || randomUUID();

  // Headers go out before the submit, so a commit that fails ends the stream with `{error}`.
  sink.open();
  let turnTaskId: string;
  try {
    const turn = await conversation.submit({attachments, content: prompt, requestId});
    turnTaskId = String(turn._id);
  } catch (error: unknown) {
    if (isNew) {
      // Sync-enabled models are soft-deleted.
      await GptHistory.updateOne({_id: historyId}, {$set: {deleted: true}});
      await registerHarnessConversation().deleteOne({_id: conversationId});
    }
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
        sentText = isNewRequest ? payload.text : sentText + payload.text;
        sink.emit(isNewRequest ? {replace: "text", text: sentText} : {text: payload.text}, {
          id: event.seq,
        });
        continue;
      }
      if (event.type === HARNESS_EVENT_TYPES.toolStarted) {
        sink.emit(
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
        sink.emit(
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
            sink.emit(frame, {id: event.seq});
          }
        }
        continue;
      }
      if (event.type !== HARNESS_EVENT_TYPES.turnFinished) {
        continue;
      }
      // Deltas are best effort; the committed reply is what the history holds.
      const reply = await replyTextOf({conversationId, turnTaskId});
      if (reply && reply !== sentText) {
        sink.emit({replace: "text", text: reply}, {id: event.seq});
      }
      if (payload.status === "failed") {
        sink.emit({error: payload.outcome?.error ?? "The reply failed"}, {id: event.seq});
      }
      const title = await titleFor({aiService, historyId, options, prompt, reply, req});
      sink.emit({done: true, historyId: historyIdText, ...(title ? {title} : {})}, {id: event.seq});
      return;
    }
    if (page.length === 0) {
      await sleep(EVENT_POLL_INTERVAL);
    }
  }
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
