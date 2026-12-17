import {
  authenticateMiddleware,
  createOpenApiBuilder,
  isAPIError,
  type OpenApiSchemaProperty,
} from "@terreno/api";
import {ASK_SURFACES, askSurfaceSchema} from "@terreno/blocks";
import type express from "express";
import {DateTime} from "luxon";
import type mongoose from "mongoose";

import {GptHistory} from "../models/gptHistory";
import {FEEDBACK_COMMENT_MAX_LENGTH, recordTraceFeedback} from "../observability/feedback";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {configureAiDatasets} from "../service/aiDatasets";
import {assertNoReservedToolNames, resolveAskKinds} from "../service/asks";
import {eligibleChatTools} from "../service/chatToolEligibility";
import {
  type ChatTurnSink,
  DEMO_RESPONSE,
  legacyRequestIdOf,
  resolveAiService,
  runChatTurn,
} from "../service/chatTurn";
import {chatCredentialsOf} from "../service/conversationCredentials";
import {streamHarnessResume} from "../service/gptResume";
import {CHAT_VIEW_HEADER} from "../service/gptViewState";
import {
  isRefusedBeforeAcceptance,
  registerChatTurnFinalizer,
  runHarnessChatTurn,
} from "../service/harnessChat";
import {
  claimLegacyRequest,
  conversationBelongsTo,
  legacyRequestClaimState,
} from "../service/harnessChatRequests";
import {listConversationTools, registerHarnessChatTools} from "../service/harnessChatTools";
import {createFrameIds, parseEventCursor} from "../service/harnessTurnFrames";
import {redactCredential} from "../service/keyedModel";
import {durableEngineError, onLegacyEngine} from "../service/legacyEngine";
import {
  authoredErrorRefOf,
  chatError,
  clientIdToken,
  logFailureRef,
  logToken,
  PROMPT_FAILED_ERROR,
  publicTextOf,
  RESUME_FAILED_ERROR,
  safeHandler,
  trustModelIdsForLogs,
} from "../service/safeLog";
import {isTurnRunning} from "../service/turnInterrupts";
import type {GptHistoryDocument, GptRouteOptions} from "../types";
import {addGptActionRoutes} from "./gptActions";
import {addGptDatasetRoutes} from "./gptDatasets";

const ASK_RESPONSE_BODY: OpenApiSchemaProperty = {
  description:
    "The user's answer to the conversation's pending ask. Send it with historyId instead of prompt.",
  properties: {
    action: {enum: ["accept", "decline", "cancel"], type: "string"},
    content: {description: "The answer, when action is accept", type: "object"},
    reason: {description: "Why the ask was cancelled, when action is cancel", type: "string"},
    toolCallId: {description: "The pending ask's toolCallId", type: "string"},
    turnTaskId: {
      description:
        "The turn that asked, as the stream's pendingAsk names it. An answer naming an earlier turn's ask is stale (409)",
      type: "string",
    },
  },
  type: "object",
};

const SURFACE_BODY: OpenApiSchemaProperty = {
  description: askSurfaceSchema.description,
  enum: [...ASK_SURFACES],
  type: "string",
};

interface SseSink extends ChatTurnSink {
  isOpen: () => boolean;
}

const DEFAULT_STREAM_RESUME_POLL_INTERVAL_MS = 500;
const DEFAULT_STREAM_STALE_AFTER_MS = 60_000;

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

const sseEvent = (payload: Record<string, unknown>): string =>
  `data: ${JSON.stringify(payload)}\n\n`;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Writes turn events as server-sent events. Headers go out when the turn opens the sink. */
const createSseSink = (res: express.Response): SseSink => {
  let isOpen = false;
  // The durable engine gives each frame its event's seq; the frames of one event get `seq`,
  // `seq.1`, ... so `Last-Event-ID` names the exact frame a client saw last.
  const frameIds = createFrameIds();
  return {
    emit: (event, meta) => {
      const id = meta?.id === undefined ? undefined : frameIds(meta.id).id;
      res.write(`${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`);
    },
    isOpen: () => isOpen,
    open: () => {
      // Opened once: a retry that acknowledges its queued prompt opens before it joins its turn.
      if (isOpen) {
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      isOpen = true;
    },
    skipId: (id) => {
      frameIds(id);
    },
  };
};

/**
 * A `/gpt/prompt` body with its `historyId` checked once for both engines: absent (or `null`)
 * starts a new chat; anything else must be an ObjectId's hex string, which is lowercased. A
 * falsy value such as `""`, `0` or `false` is malformed (400), never read as "no history".
 */
const chatPromptBodyOf = (raw: unknown): Record<string, unknown> => {
  const body = {...((raw ?? {}) as Record<string, unknown>)};
  if (body.historyId === null) {
    delete body.historyId;
  }
  if (
    body.historyId !== undefined &&
    (typeof body.historyId !== "string" || !OBJECT_ID_PATTERN.test(body.historyId))
  ) {
    throw chatError({status: 400, title: "historyId is not valid"});
  }
  // One spelling from here on: every claim, lookup and in-process registry keys on lowercase hex.
  if (typeof body.historyId === "string") {
    body.historyId = body.historyId.toLowerCase();
  }
  return body;
};

/** How a resume that fails before its stream opens answers: the stream's own fixed code. */
const RESUME_ROUTE_FAILURE = {
  detail: RESUME_FAILED_ERROR,
  message: "Error resuming a chat stream",
  title: "The chat stream could not be resumed",
} as const;

export const addGptRoutes = (router: express.Router, options: GptRouteOptions): void => {
  const {mcpService, tools: routeTools, createRequestTools} = options;
  const askKinds = resolveAskKinds(options.asks);
  const credentials = chatCredentialsOf(options);
  // The host configured these models; a model a request picks is never added here.
  trustModelIdsForLogs([options.aiService?.modelId, options.titleModelId]);
  if (options.harness) {
    registerHarnessChatTools({credentials, harness: options.harness, options});
    registerChatTurnFinalizer({credentials, harness: options.harness, options});
  }
  if (options.uiBlocks) {
    const uiBlocks = options.uiBlocks === true ? {} : options.uiBlocks;
    configureAiDatasets({
      datasetMaxRows: uiBlocks.datasetMaxRows,
      datasetTtlDays: uiBlocks.datasetTtlDays,
    });
    addGptDatasetRoutes(router, {openApiOptions: options.openApiOptions});
    addGptActionRoutes(router, options);
  }
  if (askKinds.length > 0) {
    assertNoReservedToolNames(routeTools);
  }
  const resumePollIntervalMs =
    options.streamResumePollIntervalMs ?? DEFAULT_STREAM_RESUME_POLL_INTERVAL_MS;
  const staleAfterMs = options.streamStaleAfterMs ?? DEFAULT_STREAM_STALE_AFTER_MS;

  /**
   * The history a repeated legacy `/gpt/prompt` (same `x-request-id`, same history) already
   * answered or is answering, so the repeat streams that reply instead of saving the prompt
   * again. A repeat that arrives while the first is still preparing on this instance waits for
   * its reply row.
   */
  const repeatedLegacyReply = async ({
    body,
    req,
  }: {
    body: Record<string, unknown>;
    req: express.Request;
  }): Promise<GptHistoryDocument | undefined> => {
    const requestId = legacyRequestIdOf(req);
    const historyId = typeof body.historyId === "string" ? body.historyId : undefined;
    if (!requestId || !historyId || !OBJECT_ID_PATTERN.test(historyId)) {
      return undefined;
    }
    const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
    const hasReply = (history: GptHistoryDocument | null): boolean =>
      Boolean(history?.prompts.some((prompt) => prompt.streamId === requestId));
    let history = await GptHistory.findById(historyId);
    // A minted history is not saved until the turn's first part, so wait on the running turn
    // whether or not the history exists yet.
    while (!hasReply(history) && isTurnRunning({historyId, streamId: requestId})) {
      await sleep(resumePollIntervalMs);
      history = await GptHistory.findById(historyId);
    }
    if (!history || history.userId.toString() !== userId?.toString() || !hasReply(history)) {
      return undefined;
    }
    if (history.conversationId) {
      throw durableEngineError();
    }
    return history;
  };

  /**
   * Answers a repeat of a legacy request whose turn failed with nothing saved under its id (D86):
   * the fixed failure text, then `{done}` with the chat and any ask it waits on, the frames a
   * client already reads as a send that was accepted and then failed. The original error is not
   * kept, since a provider's message can quote the conversation.
   */
  const sendFailedRequest = ({
    history,
    sink,
  }: {
    history: GptHistoryDocument | null;
    sink: SseSink;
  }): void => {
    sink.open();
    sink.emit({error: PROMPT_FAILED_ERROR});
    const toolCallId = history?.pendingAsk?.toolCallId;
    sink.emit({
      done: true,
      ...(history ? {historyId: String(history._id)} : {}),
      ...(toolCallId ? {pendingAsk: {toolCallId}} : {}),
    });
  };

  /**
   * Streams a legacy reply from its persisted rows: the reply `requestedStreamId` names, else the
   * one still streaming (or the latest, when the user stopped it). Polls until it is done.
   */
  const streamLegacyReply = async ({
    history,
    req,
    requestedStreamId,
    res,
    startOffset,
  }: {
    history: GptHistoryDocument;
    req: express.Request;
    requestedStreamId: string | undefined;
    res: express.Response;
    startOffset: number;
  }): Promise<void> => {
    const id = String(history._id);
    const offset = startOffset;
    // Without a streamId, follow the reply still streaming, or the latest reply when the user
    // stopped it and nothing replaced it (an interrupt whose new turn failed), so a reconnecting
    // client still gets its final text.
    const latestReply = history.prompts.findLast((p) => p.type === "assistant");
    const reply = requestedStreamId
      ? history.prompts.find((p) => p.streamId === requestedStreamId)
      : (history.prompts.findLast((p) => p.status === "streaming") ??
        (latestReply?.status === "interrupted" ? latestReply : undefined));
    const streamId = reply?.streamId;
    // A send whose claim another instance holds has no row until that holder's first part: follow
    // its request id while the claim stays live, up to the stream's stale window (D86).
    const awaitedStreamId = !reply && requestedStreamId ? requestedStreamId : undefined;
    const awaitRowUntil = DateTime.now().plus({milliseconds: staleAfterMs});

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.write(sseEvent({historyId: id, resumed: true, ...(streamId ? {streamId} : {})}));

    let isClosed = false;
    req.on("close", () => {
      isClosed = true;
    });

    let isInitialPoll = true;
    let sentText: string | undefined;
    let sentLength = offset;
    try {
      while (!isClosed) {
        const followedId = streamId ?? awaitedStreamId;
        const current = followedId ? await GptHistory.findById(id) : history;
        if (!current) {
          res.write(sseEvent({error: "History not found"}));
          break;
        }
        const currentReply = followedId
          ? current.prompts.find((p) => p.streamId === followedId)
          : undefined;
        if (awaitedStreamId && !currentReply) {
          const claim = await legacyRequestClaimState({
            historyId: current._id,
            requestId: awaitedStreamId,
            userId: current.userId,
          });
          if (claim === "failed") {
            const toolCallId = current.pendingAsk?.toolCallId;
            res.write(sseEvent({error: PROMPT_FAILED_ERROR}));
            res.write(
              sseEvent({
                done: true,
                historyId: id,
                ...(toolCallId ? {pendingAsk: {toolCallId}} : {}),
              })
            );
            break;
          }
          if (claim === "live" && DateTime.now() < awaitRowUntil) {
            await sleep(resumePollIntervalMs);
            continue;
          }
        }
        const text = currentReply?.text ?? "";

        if (isInitialPoll && offset > 0) {
          // The client can have loaded a stale placeholder before reconnecting.
          res.write(sseEvent({replace: true, text}));
        } else if (sentText !== undefined && !text.startsWith(sentText)) {
          // Text from a step that turned into a tool call was discarded; resend the reply
          res.write(sseEvent({replace: true, text}));
        } else if (text.length > sentLength) {
          res.write(sseEvent({text: text.slice(sentLength)}));
        }
        isInitialPoll = false;
        sentText = text;
        sentLength = text.length;

        if (currentReply?.status === "streaming") {
          const sinceUpdateMs = DateTime.now()
            .diff(DateTime.fromJSDate(current.updated))
            .toMillis();
          if (sinceUpdateMs > staleAfterMs) {
            await GptHistory.updateOne(
              onLegacyEngine({
                _id: current._id,
                prompts: {$elemMatch: {status: "streaming", streamId: followedId}},
              }),
              {$set: {"prompts.$.status": "error"}}
            );
            res.write(sseEvent({error: "The reply was interrupted before it finished"}));
            res.write(sseEvent({done: true, historyId: id}));
            break;
          }
          await sleep(resumePollIntervalMs);
          continue;
        }

        for (const part of currentReply?.content ?? []) {
          if (part.type === "image") {
            res.write(sseEvent({image: {mimeType: part.mimeType, url: part.url}}));
          }
        }
        if (currentReply?.status === "error") {
          res.write(sseEvent({error: "The reply was interrupted before it finished"}));
        }
        if (currentReply?.status === "interrupted") {
          res.write(sseEvent({interrupted: true}));
        }
        res.write(
          sseEvent({done: true, historyId: id, ...(current.title ? {title: current.title} : {})})
        );
        break;
      }
    } catch (error) {
      const errorRef = logFailureRef({error, message: "Error resuming GPT stream"});
      res.write(sseEvent({error: RESUME_FAILED_ERROR, errorRef}));
    }
    res.end();
  };

  router.post(
    "/gpt/prompt",
    [
      authenticateMiddleware(),
      createOpenApiBuilder(options.openApiOptions ?? {})
        .withTags(["gpt"])
        .withSummary("Stream a GPT chat response")
        .withRequestBody({
          ...(askKinds.length > 0 ? {askResponse: ASK_RESPONSE_BODY} : {}),
          attachments: {
            items: {
              properties: {
                filename: {type: "string"},
                mimeType: {type: "string"},
                type: {type: "string"},
                url: {type: "string"},
              },
              type: "object",
            },
            type: "array",
          },
          historyId: {type: "string"},
          interrupt: {
            description:
              "Stop the reply this conversation is still streaming, keeping its partial text, before running this prompt",
            type: "boolean",
          },
          model: {type: "string"},
          projectId: {type: "string"},
          prompt: {type: "string"},
          surface: SURFACE_BODY,
          systemPrompt: {type: "string"},
        })
        .withResponse(200, {data: {type: "string"}})
        .build(),
    ],
    // Use a raw handler instead of asyncHandler so we can control error responses
    // for both pre-stream (JSON) and mid-stream (SSE) errors.
    async (req: express.Request, res: express.Response) => {
      const sink = createSseSink(res);
      let isClosed = false;
      res.on("close", () => {
        isClosed = true;
      });
      try {
        const body = chatPromptBodyOf(req.body);
        if (options.harness) {
          await runHarnessChatTurn({
            body,
            credentials,
            isClosed: () => isClosed,
            options,
            req,
            sink,
          });
        } else {
          const repeated = await repeatedLegacyReply({body, req});
          if (repeated) {
            await streamLegacyReply({
              history: repeated,
              req,
              requestedStreamId: legacyRequestIdOf(req),
              res,
              startOffset: 0,
            });
            return;
          }
          // Two instances retrying one submission run it once: the second streams the reply the
          // first saves (D53).
          const claim = await claimLegacyRequest({
            historyId: body.historyId,
            isClosed: () => isClosed,
            requestId: legacyRequestIdOf(req),
            userId: (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id,
          });
          if (claim.kind === "closed") {
            return;
          }
          if (claim.kind === "reply") {
            if (claim.history.conversationId) {
              throw durableEngineError();
            }
            await streamLegacyReply({
              history: claim.history,
              req,
              requestedStreamId: legacyRequestIdOf(req),
              res,
              startOffset: 0,
            });
            return;
          }
          if (claim.kind === "failed") {
            if (claim.history?.conversationId) {
              throw durableEngineError();
            }
            sendFailedRequest({history: claim.history, sink});
            res.end();
            return;
          }
          // A turn that sent `{error}` failed, whether it then ended through its failure path or
          // finished after a stream error part.
          let isFailed = false;
          const turnSink: SseSink = {
            ...sink,
            emit: (event, meta) => {
              if ("error" in event && typeof event.error === "string") {
                isFailed = true;
              }
              sink.emit(event, meta);
            },
          };
          try {
            await runChatTurn({
              body,
              ...(claim.kind === "first" ? {isClaimHeld: claim.isHeld} : {}),
              options,
              req,
              sink: turnSink,
            });
          } finally {
            if (claim.kind === "first") {
              // Marked before the claim is freed, so a repeat waiting on the claim finds the
              // failure, not a free claim to run the send again under (D86).
              if (isFailed) {
                await claim.fail().catch((error: unknown) => {
                  logFailureRef({
                    error,
                    level: "warn",
                    message: "Could not record a failed legacy request",
                  });
                });
              }
              await claim.release();
            }
          }
        }
        res.end();
      } catch (caught) {
        // Catch-all for errors thrown before or after SSE streaming. A caller's key never
        // reaches the log or the response.
        // The durable engine's `{error}` frame always says whether it had accepted the turn
        // (D83), so a client tells a refusal from a turn that was accepted and then failed. The
        // legacy engine sends no such field.
        const refused = options.harness ? {refused: isRefusedBeforeAcceptance(caught)} : {};
        const error = redactCredential(caught, req.header("x-ai-api-key"));
        if (!isAPIError(error)) {
          // Any other error can be a provider's or storage's, quoting the request, an object
          // name or a file: the log and the client get fixed text and an opaque ref (D43).
          const errorRef = logFailureRef({error, message: "GPT prompt handler error"});
          if (sink.isOpen()) {
            res.write(
              `data: ${JSON.stringify({error: PROMPT_FAILED_ERROR, errorRef, ...refused})}\n\n`
            );
            res.end();
            return;
          }
          res.status(500).json({
            detail: PROMPT_FAILED_ERROR,
            errorRef,
            status: 500,
            title: "Internal server error",
          });
          return;
        }
        // Only text this package wrote reaches the client, as `publicChatFailure` decides it (D85).
        const shown = publicTextOf(error, "The chat request failed");
        const message = shown.title;
        const {status} = error;
        // An APIError's title can come from a host callback and its stack quotes it: the log
        // gets the status and an opaque ref, never the text (D63, D65). A failure this package
        // already logged by ref (a storage upload) keeps that ref, so it can be found; a host
        // error's own `errorRef` is host text and is never sent (R24 codex R1).
        const errorRef = authoredErrorRefOf(error);
        logFailureRef({
          context: {status, uploadErrorRef: logToken(errorRef)},
          error,
          level: status >= 500 ? "error" : "warn",
          message: "GPT prompt handler error",
        });
        if (sink.isOpen()) {
          // Already sent SSE headers — send error as SSE event
          res.write(
            `data: ${JSON.stringify({error: message, ...(errorRef ? {errorRef} : {}), ...refused})}\n\n`
          );
          res.end();
          return;
        }
        // Haven't started SSE — send a normal JSON error response
        const fields = error.meta?.fields;
        res.status(status).json({
          detail: shown.detail ?? message,
          ...(errorRef ? {errorRef} : {}),
          ...(fields ? {fields} : {}),
          status,
          title: shown.title,
        });
      }
    }
  );

  // Re-attach to a reply that /gpt/prompt is still streaming (e.g. after a reload or remount).
  // Polls the persisted partial output, so it works across server instances.
  router.get(
    "/gpt/histories/:id/stream",
    [
      authenticateMiddleware(),
      createOpenApiBuilder(options.openApiOptions ?? {})
        .withTags(["gpt"])
        .withSummary("Resume an in-flight GPT reply as SSE")
        .withPathParameter("id", {type: "string"})
        .withQueryParameter(
          "streamId",
          {type: "string"},
          {description: "Reply to follow. Defaults to the latest streaming reply."}
        )
        .withQueryParameter(
          "offset",
          {type: "number"},
          {description: "Characters of the reply the client already shows. Defaults to 0."}
        )
        .withQueryParameter(
          "lastEventId",
          {type: "string"},
          {
            description:
              "Harness engine: resume after this frame id (`seq`, or `seq.k` for the k-th later frame of one event). The Last-Event-ID header wins.",
          }
        )
        .withResponse(200, {data: {type: "string"}})
        .build(),
    ],
    safeHandler(async (req: express.Request, res: express.Response) => {
      const {id} = req.params;
      const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
      const requestedStreamId =
        typeof req.query.streamId === "string" ? req.query.streamId : undefined;
      const parsedOffset = Number(req.query.offset ?? 0);
      const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

      const history = await GptHistory.findById(id);
      if (!history) {
        throw chatError({status: 404, title: "History not found"});
      }
      if (history.userId.toString() !== userId?.toString()) {
        throw chatError({status: 403, title: "Not authorized to access this history"});
      }

      const conversationId = history.get("conversationId") as mongoose.Types.ObjectId | undefined;
      if (options.harness && conversationId) {
        if (!(await conversationBelongsTo({conversationId, historyId: history._id, userId}))) {
          throw chatError({status: 404, title: "Conversation not found"});
        }
        // The outgoing response closing is the client going away; the request can end first.
        let isHarnessClosed = false;
        res.on("close", () => {
          isHarnessClosed = true;
        });
        const lastEventId = parseEventCursor(
          String(req.header("last-event-id") ?? req.query.lastEventId ?? "")
        );
        await streamHarnessResume({
          conversationId,
          historyId: history._id,
          isClosed: () => isHarnessClosed,
          isView: req.header(CHAT_VIEW_HEADER) === "1",
          lastEventId,
          offset,
          options,
          ownerId: history.userId,
          res,
          turnTaskId: requestedStreamId,
        });
        return;
      }

      if (conversationId) {
        throw durableEngineError();
      }
      await streamLegacyReply({history, req, requestedStreamId, res, startOffset: offset});
      res.end();
    }, RESUME_ROUTE_FAILURE)
  );

  router.patch(
    "/gpt/histories/:id/rating",
    [
      authenticateMiddleware(),
      createOpenApiBuilder(options.openApiOptions ?? {})
        .withTags(["gpt"])
        .withSummary("Rate a prompt in a GPT history")
        .withPathParameter("id", {type: "string"})
        .withRequestBody({
          comment: {
            description:
              "Optional comment on the rating (≤ 2000 chars), recorded on the reply's trace",
            type: "string",
          },
          promptIndex: {type: "number"},
          rating: {
            // `null` clears the rating; listed so the request validator accepts it.
            enum: ["up", "down", null] as unknown as string[],
            nullable: true,
            type: "string",
          },
        })
        .withResponse(200, {data: {type: "object"}})
        .build(),
    ],
    safeHandler(async (req: express.Request, res: express.Response) => {
      const {id} = req.params;
      const {comment, promptIndex, rating} = req.body;
      const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;

      if (typeof promptIndex !== "number" || !Number.isInteger(promptIndex) || promptIndex < 0) {
        throw chatError({status: 400, title: "promptIndex must be a non-negative number"});
      }
      if (rating !== null && rating !== "up" && rating !== "down") {
        throw chatError({status: 400, title: "rating must be 'up', 'down', or null"});
      }
      if (comment !== undefined && typeof comment !== "string") {
        throw chatError({status: 400, title: "comment must be a string"});
      }
      if (typeof comment === "string" && comment.trim().length > FEEDBACK_COMMENT_MAX_LENGTH) {
        throw chatError({
          status: 400,
          title: `comment must be at most ${FEEDBACK_COMMENT_MAX_LENGTH} characters`,
        });
      }

      const history = await GptHistory.findById(id);
      if (!history) {
        throw chatError({status: 404, title: "History not found"});
      }
      if (history.userId.toString() !== userId?.toString()) {
        throw chatError({status: 403, title: "Not authorized to access this history"});
      }
      if (promptIndex >= history.prompts.length) {
        throw chatError({status: 400, title: "promptIndex out of range"});
      }

      // One field update, so rows a running turn appends meanwhile are kept.
      const ratingPath = `prompts.${promptIndex}.rating`;
      await GptHistory.updateOne(
        {_id: history._id},
        rating === null ? {$unset: {[ratingPath]: ""}} : {$set: {[ratingPath]: rating}}
      );

      // The rating is also the reply's thumbs feedback when its trace exists; a missing trace
      // (old history, no local trace sink) never fails the rating.
      const traceId = history.prompts[promptIndex]?.traceId;
      if (traceId && userId) {
        const trimmed = typeof comment === "string" ? comment.trim() : "";
        try {
          if (!(await registerObsTrace().exists({_id: traceId}))) {
            return res.json({data: {promptIndex, rating}});
          }
          await recordTraceFeedback({
            input: {thumbs: rating, ...(trimmed && rating !== null ? {comment: trimmed} : {})},
            traceId,
            user: {id: userId.toString()},
          });
        } catch (error) {
          // The rating is already saved; the trace score is best-effort.
          logFailureRef({
            context: {traceId: clientIdToken(traceId)},
            error,
            message: "Failed to record chat rating as trace feedback",
          });
        }
      }

      return res.json({data: {promptIndex, rating}});
    })
  );

  router.post(
    "/gpt/remix",
    [
      authenticateMiddleware(),
      createOpenApiBuilder(options.openApiOptions ?? {})
        .withTags(["gpt"])
        .withSummary("Remix text")
        .withRequestBody({
          text: {type: "string"},
        })
        .withResponse(200, {data: {type: "string"}})
        .build(),
    ],
    safeHandler(async (req: express.Request, res: express.Response) => {
      const {text} = req.body;
      const userId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
      const hasPromptReference =
        typeof req.body.promptName === "string" || typeof req.body.promptLabel === "string";
      const isAdmin = (req.user as {admin?: boolean} | undefined)?.admin === true;

      if (!text || typeof text !== "string") {
        throw chatError({status: 400, title: "text is required"});
      }
      if (hasPromptReference && !isAdmin) {
        throw chatError({status: 403, title: "Prompt registry selection requires admin access"});
      }

      const aiService = resolveAiService(req, options);
      if (!aiService) {
        return res.json({data: DEMO_RESPONSE});
      }

      const result = await aiService.generateRemix({text, userId});
      return res.json({data: result});
    })
  );

  router.get(
    "/gpt/tools",
    [
      authenticateMiddleware(),
      createOpenApiBuilder(options.openApiOptions ?? {})
        .withTags(["gpt"])
        .withSummary("List available AI tools")
        .withResponse(200, {
          data: {
            items: {
              properties: {
                description: {type: "string"},
                name: {type: "string"},
                source: {type: "string"},
              },
              type: "object",
            },
            type: "array",
          },
        })
        .build(),
    ],
    safeHandler(async (req: express.Request, res: express.Response) => {
      const tools: Array<{name: string; description: string; source: string}> = [];
      // The tools a chat on this route would offer, by the rule both engines use.
      const eligibility = {
        areAsksOn: resolveAskKinds(options.asks).length > 0,
        engine: options.harness ? ("durable" as const) : ("legacy" as const),
      };

      // Static tools from route config
      if (routeTools) {
        for (const [name, t] of Object.entries(eligibleChatTools(routeTools, eligibility))) {
          tools.push({
            description: (t as {description?: string}).description ?? "",
            name,
            source: "builtin",
          });
        }
      }

      // Per-user tools: a durable chat offers its conversation tools (and ignores
      // createRequestTools), so the list does too, built for the signed-in user only.
      if (options.harness) {
        const ownerId = (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
        const conversationTools = ownerId
          ? await listConversationTools({options, userId: String(ownerId)})
          : [];
        for (const t of conversationTools) {
          tools.push({description: t.description ?? "", name: t.name, source: "builtin"});
        }
      } else if (createRequestTools) {
        const requestTools = eligibleChatTools(createRequestTools(req), eligibility);
        for (const [name, t] of Object.entries(requestTools)) {
          tools.push({
            description: (t as {description?: string}).description ?? "",
            name,
            source: "builtin",
          });
        }
      }

      // MCP tools
      if (mcpService) {
        try {
          const mcpTools = eligibleChatTools(await mcpService.getTools(), eligibility);
          for (const [name, t] of Object.entries(mcpTools)) {
            tools.push({
              description: (t as {description?: string}).description ?? "",
              name,
              source: "mcp",
            });
          }
        } catch {
          // MCP tool discovery failure should not break the request
        }
      }

      return res.json({data: tools});
    })
  );
};
