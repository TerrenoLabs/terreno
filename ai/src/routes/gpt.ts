import {
  APIError,
  createOpenApiBuilder,
  defineRoutes,
  type HookContext,
  isAPIError,
  logger,
  type OpenApiSchemaProperty,
  Permissions,
  reply,
  stream,
} from "@terreno/api";
import {ASK_SURFACES, askSurfaceSchema} from "@terreno/blocks";
import type express from "express";
import {DateTime} from "luxon";
import type mongoose from "mongoose";

import {GptHistory} from "../models/gptHistory";
import {FEEDBACK_COMMENT_MAX_LENGTH, recordTraceFeedback} from "../observability/feedback";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {mountObservabilityRoutes} from "../observability/routes/observabilityRouteAccess";
import {configureAiDatasets} from "../service/aiDatasets";
import {assertNoReservedToolNames, resolveAskKinds} from "../service/asks";
import {type ChatTurnSink, DEMO_RESPONSE, resolveAiService, runChatTurn} from "../service/chatTurn";
import type {GptHistoryDocument, GptRouteOptions} from "../types";
import {addGptActionRoutes} from "./gptActions";
import {addGptDatasetRoutes} from "./gptDatasets";
import {hookContextOf} from "./routeContext";

const ASK_RESPONSE_BODY: OpenApiSchemaProperty = {
  description:
    "The user's answer to the conversation's pending ask. Send it with historyId instead of prompt.",
  properties: {
    action: {enum: ["accept", "decline", "cancel"], type: "string"},
    content: {description: "The answer, when action is accept", type: "object"},
    reason: {description: "Why the ask was cancelled, when action is cancel", type: "string"},
    toolCallId: {description: "The pending ask's toolCallId", type: "string"},
  },
  type: "object",
};

const SURFACE_BODY: OpenApiSchemaProperty = {
  description: askSurfaceSchema.description,
  enum: [...ASK_SURFACES],
  type: "string",
};

const DEFAULT_STREAM_RESUME_POLL_INTERVAL_MS = 500;
const DEFAULT_STREAM_STALE_AFTER_MS = 60_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Runs a chat turn and answers with its events as a stream. A failure before the turn opens its
 * stream (a bad request) throws, so it is a JSON error; a failure after is sent as an `{error}`
 * event. The turn keeps running and saving if the client leaves.
 */
const streamChatTurn = async ({
  body,
  ctx,
  options,
}: {
  body: Record<string, unknown>;
  ctx: HookContext;
  options: GptRouteOptions;
}): Promise<ReturnType<typeof reply> | ReturnType<typeof stream>> => {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let isDone = false;
  let isOpen = false;
  let failure: unknown;
  let hasFailed = false;
  let markOpened: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve;
  });
  const turn = runChatTurn({
    body,
    ctx,
    options,
    sink: {
      emit: (event) => {
        queue.push(event);
        wake?.();
      },
      open: () => {
        isOpen = true;
        markOpened();
      },
    },
  })
    .catch((error: unknown) => {
      hasFailed = true;
      failure = error;
      const message = error instanceof Error ? error.message : String(error);
      logger.error("GPT prompt handler error", {
        error: message,
        stack: error instanceof Error ? error.stack : undefined,
        status: isAPIError(error) ? error.status : 500,
      });
    })
    .finally(() => {
      isDone = true;
      wake?.();
      markOpened();
    });
  await opened;
  if (!isOpen) {
    await turn;
    if (hasFailed) {
      const message = failure instanceof Error ? failure.message : String(failure);
      const status = isAPIError(failure) ? failure.status : 500;
      const fields = isAPIError(failure) ? failure.meta?.fields : undefined;
      // The body the chat clients already read: detail always present.
      return reply(status, {
        detail: (isAPIError(failure) ? failure.detail : undefined) ?? message,
        ...(fields ? {fields} : {}),
        status,
        title: isAPIError(failure) ? failure.title : "Internal server error",
      });
    }
  }
  async function* frames(): AsyncGenerator<unknown> {
    for (;;) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (isDone) {
        break;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    if (hasFailed) {
      yield {error: failure instanceof Error ? failure.message : String(failure)};
    }
  }
  return stream(frames(), {format: "sse"});
};

export const addGptRoutes = (router: express.Router, options: GptRouteOptions): void => {
  const {mcpService, tools: routeTools, createRequestTools} = options;
  const askKinds = resolveAskKinds(options.asks);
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

  /** Re-attaches to a reply that /gpt/prompt is still streaming (after a reload or remount). */
  async function* resumeFrames({
    historyId,
    history,
    offset,
    requestedStreamId,
  }: {
    historyId: string;
    history: GptHistoryDocument;
    offset: number;
    requestedStreamId: string | undefined;
  }): AsyncGenerator<Record<string, unknown>> {
    // Without a streamId, follow the reply still streaming, or the latest reply when the user
    // stopped it and nothing replaced it (an interrupt whose new turn failed), so a reconnecting
    // client still gets its final text.
    const latestReply = history.prompts.findLast((p) => p.type === "assistant");
    const reply = requestedStreamId
      ? history.prompts.find((p) => p.streamId === requestedStreamId)
      : (history.prompts.findLast((p) => p.status === "streaming") ??
        (latestReply?.status === "interrupted" ? latestReply : undefined));
    const streamId = reply?.streamId;
    yield {historyId, resumed: true, ...(streamId ? {streamId} : {})};

    let isInitialPoll = true;
    let sentText: string | undefined;
    let sentLength = offset;
    try {
      for (;;) {
        const current = streamId ? await GptHistory.findById(historyId) : history;
        if (!current) {
          yield {error: "History not found"};
          return;
        }
        const currentReply = streamId
          ? current.prompts.find((p) => p.streamId === streamId)
          : undefined;
        const text = currentReply?.text ?? "";

        if (isInitialPoll && offset > 0) {
          // The client can have loaded a stale placeholder before reconnecting.
          yield {replace: true, text};
        } else if (sentText !== undefined && !text.startsWith(sentText)) {
          // Text from a step that turned into a tool call was discarded; resend the reply
          yield {replace: true, text};
        } else if (text.length > sentLength) {
          yield {text: text.slice(sentLength)};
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
              {_id: current._id, prompts: {$elemMatch: {status: "streaming", streamId}}},
              {$set: {"prompts.$.status": "error"}}
            );
            yield {error: "The reply was interrupted before it finished"};
            yield {done: true, historyId};
            return;
          }
          await sleep(resumePollIntervalMs);
          continue;
        }

        for (const part of currentReply?.content ?? []) {
          if (part.type === "image") {
            yield {image: {mimeType: part.mimeType, url: part.url}};
          }
        }
        if (currentReply?.status === "error") {
          yield {error: "The reply was interrupted before it finished"};
        }
        if (currentReply?.status === "interrupted") {
          yield {interrupted: true};
        }
        yield {done: true, historyId, ...(current.title ? {title: current.title} : {})};
        return;
      }
    } catch (error) {
      logger.error("Error resuming GPT stream", {
        error: error instanceof Error ? error.message : String(error),
      });
      yield {error: error instanceof Error ? error.message : "Unknown error"};
    }
  }

  const table = defineRoutes("/gpt", {
    "GET /histories/:id/stream": {
      handler: async (ctx) => {
        const {id} = ctx.params;
        const userId = (ctx.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
        const query = (ctx.query ?? {}) as Record<string, unknown>;
        const requestedStreamId = typeof query.streamId === "string" ? query.streamId : undefined;
        const parsedOffset = Number(query.offset ?? 0);
        const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

        const history = await GptHistory.findById(id);
        if (!history) {
          throw new APIError({status: 404, title: "History not found"});
        }
        if (history.userId.toString() !== userId?.toString()) {
          throw new APIError({status: 403, title: "Not authorized to access this history"});
        }
        return stream(resumeFrames({history, historyId: id, offset, requestedStreamId}), {
          format: "sse",
        });
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "GET /tools": {
      handler: async (ctx) => {
        const tools: Array<{name: string; description: string; source: string}> = [];

        // Static tools from route config
        if (routeTools) {
          for (const [name, t] of Object.entries(routeTools)) {
            tools.push({
              description: (t as {description?: string}).description ?? "",
              name,
              source: "builtin",
            });
          }
        }

        // Per-request tools
        if (createRequestTools) {
          const requestTools = createRequestTools(hookContextOf(ctx));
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
            const mcpTools = await mcpService.getTools();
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

        return tools;
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "PATCH /histories/:id/rating": {
      handler: async (ctx) => {
        const {id} = ctx.params;
        const {comment, promptIndex, rating} = (ctx.body ?? {}) as Record<string, unknown>;
        const userId = (ctx.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;

        if (typeof promptIndex !== "number" || !Number.isInteger(promptIndex) || promptIndex < 0) {
          throw new APIError({status: 400, title: "promptIndex must be a non-negative number"});
        }
        if (rating !== null && rating !== "up" && rating !== "down") {
          throw new APIError({status: 400, title: "rating must be 'up', 'down', or null"});
        }
        if (comment !== undefined && typeof comment !== "string") {
          throw new APIError({status: 400, title: "comment must be a string"});
        }
        if (typeof comment === "string" && comment.trim().length > FEEDBACK_COMMENT_MAX_LENGTH) {
          throw new APIError({
            status: 400,
            title: `comment must be at most ${FEEDBACK_COMMENT_MAX_LENGTH} characters`,
          });
        }

        const history = await GptHistory.findById(id);
        if (!history) {
          throw new APIError({status: 404, title: "History not found"});
        }
        if (history.userId.toString() !== userId?.toString()) {
          throw new APIError({status: 403, title: "Not authorized to access this history"});
        }
        if (promptIndex >= history.prompts.length) {
          throw new APIError({status: 400, title: "promptIndex out of range"});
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
              return {promptIndex, rating};
            }
            await recordTraceFeedback({
              input: {thumbs: rating, ...(trimmed && rating !== null ? {comment: trimmed} : {})},
              traceId,
              user: {id: userId.toString()},
            });
          } catch (error) {
            // The rating is already saved; the trace score is best-effort.
            logger.error("Failed to record chat rating as trace feedback", {error, traceId});
          }
        }

        return {promptIndex, rating};
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /prompt": {
      handler: (ctx) =>
        streamChatTurn({
          body: (ctx.body ?? {}) as Record<string, unknown>,
          ctx: hookContextOf(ctx),
          options,
        }),
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /remix": {
      handler: async (ctx) => {
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const {text} = body;
        const userId = (ctx.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;
        const hasPromptReference =
          typeof body.promptName === "string" || typeof body.promptLabel === "string";
        const isAdmin = (ctx.user as {admin?: boolean} | undefined)?.admin === true;

        if (!text || typeof text !== "string") {
          throw new APIError({status: 400, title: "text is required"});
        }
        if (hasPromptReference && !isAdmin) {
          throw new APIError({
            status: 403,
            title: "Prompt registry selection requires admin access",
          });
        }

        const aiService = resolveAiService(hookContextOf(ctx), options);
        if (!aiService) {
          return DEMO_RESPONSE;
        }

        const result = await aiService.generateRemix({text, userId});
        return result;
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  const openApi = (): ReturnType<typeof createOpenApiBuilder> =>
    createOpenApiBuilder(options.openApiOptions ?? {}).withTags(["gpt"]);
  mountObservabilityRoutes(router, table, [], {
    "GET /gpt/histories/:id/stream": openApi()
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
      .withResponse(200, {data: {type: "string"}})
      .build(),
    "GET /gpt/tools": openApi()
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
    "PATCH /gpt/histories/:id/rating": openApi()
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
    "POST /gpt/prompt": openApi()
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
    "POST /gpt/remix": openApi()
      .withSummary("Remix text")
      .withRequestBody({
        text: {type: "string"},
      })
      .withResponse(200, {data: {type: "string"}})
      .build(),
  });
};
