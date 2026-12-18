import {randomUUID} from "node:crypto";
import {setTimeout as pause} from "node:timers/promises";
import {isAPIError, logger} from "@terreno/api";
import type express from "express";
import type mongoose from "mongoose";
import {HarnessConversationBusyError} from "../harness/conversation";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {GptHistory} from "../models/gptHistory";
import {gptHistoryProjection, isHarnessChat} from "../service/chatHistory";
import type {GptRouteOptions} from "../types";

interface Stream {
  historyId: string;
  streamId: string;
  req: express.Request;
  res: express.Response;
  pollMs: number;
  resumed: boolean;
}

// An SSE id belongs to exactly one persisted delta. The final snapshot corrects missing
// deltas (including TTL expiry) and never concatenates two model attempts.
export const followChat = async ({
  historyId,
  streamId,
  req,
  res,
  pollMs,
  resumed,
}: Stream): Promise<void> => {
  const events = registerHarnessEvent();
  const raw = req.get("Last-Event-ID") ?? "";
  let seq = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;
  const filter = {"payload.turnTaskId": streamId, streamId: historyId, type: "delta" as const};
  const emit = (body: object, id?: number): void => {
    res.write(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(body)}\n\n`);
  };
  try {
    const previous = seq
      ? (
          await events
            .find({...filter, seq})
            .limit(1)
            .lean()
        )[0]
      : null;
    if (!previous) {
      seq = 0;
    }
    let attempt = (previous?.payload as {requestKey: string} | undefined)?.requestKey;
    let text = "";
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    emit({historyId, streamId, ...(resumed ? {resumed: true} : {started: true})});
    while (!res.destroyed) {
      const current = await GptHistory.findById(historyId)
        .select({prompts: {$elemMatch: {streamId}}})
        .lean();
      const reply = current?.prompts?.[0];
      if (reply?.status !== "streaming") {
        if (reply && (previous || text !== reply.text || resumed)) {
          emit({replace: Boolean(previous || text || resumed), text: reply.text});
        }
        if (!reply || reply.status === "error") {
          emit({error: "The reply could not be completed"});
        } else if (reply.status === "interrupted") {
          emit({interrupted: true});
        }
        emit({done: true, historyId});
        res.end();
        return;
      }
      const batch = await events
        .find({...filter, seq: {$gt: seq}})
        .sort({seq: 1})
        .limit(100)
        .lean();
      for (const event of batch) {
        const delta = event.payload as {requestKey: string; text: string};
        const replace = attempt !== delta.requestKey && (attempt !== undefined || resumed);
        text = replace ? delta.text : text + delta.text;
        attempt = delta.requestKey;
        seq = event.seq;
        emit({...(replace ? {replace: true} : {}), text: delta.text}, seq);
      }
      if (batch.length < 100) {
        await pause(pollMs);
      }
    }
  } catch {
    logger.error("Durable chat stream failed", {headersSent: res.headersSent});
    if (!res.headersSent) {
      res.status(503).json({title: "Chat stream unavailable"});
      return;
    }
    res.end('data: {"error":"Chat stream unavailable"}\n\n');
  }
};

type DurableChat = NonNullable<GptRouteOptions["durableChat"]>;

// The client can lose the entire first response, including the generated history id.
// The unique index arbitrates concurrent creates. submit() deduplicates the turn itself.
const firstChatId = async ({
  chat,
  requestId,
  userId,
}: {
  chat: DurableChat;
  requestId: string;
  userId: mongoose.Types.ObjectId;
}): Promise<string> => {
  const lookup = () =>
    registerHarnessConversation().findOneOrNone({
      creationRequestId: requestId,
      projectionName: gptHistoryProjection.name,
      userId,
    });
  const existing = await lookup();
  if (existing) {
    return String(existing._id);
  }
  try {
    const handle = await chat.harness.createConversation({
      agent: chat.agent,
      projection: {name: gptHistoryProjection.name, requestId},
      userId,
    });
    return handle.id;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 11000) {
      const winner = await lookup();
      if (winner) {
        return String(winner._id);
      }
    }
    throw error;
  }
};

export const submitChat = async (
  req: express.Request,
  res: express.Response,
  chat: DurableChat,
  pollMs: number
): Promise<void> => {
  const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
  const body = req.body ?? {};
  const {prompt, historyId} = body;
  const requestId = req.get("x-request-id") ?? randomUUID();
  if (
    !userId ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    (historyId !== undefined &&
      (typeof historyId !== "string" || !/^[a-f0-9]{24}$/i.test(historyId))) ||
    !requestId.trim() ||
    requestId.length > 256 ||
    req.get("x-ai-api-key") !== undefined ||
    Object.keys(body).some((key) => key !== "prompt" && key !== "historyId")
  ) {
    res.status(400).json({title: "Durable chat requires a text prompt and optional historyId"});
    return;
  }
  try {
    const id = historyId ?? (await firstChatId({chat, requestId, userId}));
    if (!(await GptHistory.exists({_id: id, userId}))) {
      res.status(404).json({title: "History not found"});
      return;
    }
    if (!(await isHarnessChat(String(id)))) {
      res.status(409).json({title: "This history belongs to the legacy engine"});
      return;
    }
    const conversation = await chat.harness.conversation(id);
    if (
      conversation.document.projectionName !== gptHistoryProjection.name ||
      !conversation.document.userId?.equals(userId) ||
      conversation.document.agent.name !== chat.agent.name
    ) {
      res.status(409).json({title: "Incompatible history"});
      return;
    }
    const task = await conversation.submit({content: prompt, requestId});
    await followChat({
      historyId: conversation.id,
      pollMs,
      req,
      res,
      resumed: false,
      streamId: String(task._id),
    });
  } catch (error) {
    if (error instanceof HarnessConversationBusyError) {
      res.status(409).json({title: "A reply is already in progress"});
      return;
    }
    const status =
      isAPIError(error) && error.status >= 400 && error.status < 500 ? error.status : 503;
    if (status === 503) {
      logger.error("Durable chat submission failed", {status});
    }
    res.status(status).json({title: status === 404 ? "History not found" : "Chat unavailable"});
  }
};
