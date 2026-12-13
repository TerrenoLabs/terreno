import {
  defaultResponseHandler,
  forceSyncSeqOnUpdate,
  getOpenApiSpecForModel,
  isAPIError,
  type JSONValue,
  type ModelRouterOptions,
  modelRouter,
  mongooseErrorToAPIError,
  Permissions,
  z,
} from "@terreno/api";
import {
  type AskResponseWithToolCallId,
  type PendingAskListItem,
  pendingAskListSchema,
  resolveButtonAnswer,
  type TurnRequest,
  type TurnResult,
  turnRequestSchema,
  turnResultSchema,
} from "@terreno/blocks";
import type express from "express";
import {DateTime} from "luxon";
import type mongoose from "mongoose";
import {
  GptHistory,
  LINKED_HISTORY,
  setFailedSoftDeleteUndo,
  setSoftDeleteFence,
} from "../models/gptHistory";
import {askIdentityFrame, askIdentityOf, isSameAsk} from "../service/askIdentity";
import {assertNoReservedToolNames, resolveAskKinds} from "../service/asks";
import {
  collectBufferedTurn,
  resolveStoredAttachmentUrls,
  runBufferedChatTurn,
  staleAskError,
} from "../service/chatTurn";
import {chatCredentialsOf} from "../service/conversationCredentials";
import {linkHistory, migrateOnDemand, runHarnessChatTurn} from "../service/harnessChat";
import {idleConversationError, interruptConversation} from "../service/harnessChatControl";
import {conversationBelongsTo} from "../service/harnessChatRequests";
import {
  closeForDelete,
  finishAbandonedChatDeletes,
  finishChatDelete,
  newDeleteToken,
  releaseDeleteTokens,
  renewDeleteToken,
} from "../service/historyDeletes";
import {
  aiLog,
  chatError,
  clientIdToken,
  logFailureRef,
  logToken,
  publicChatFailure,
  publicDetail,
  withPublicFailures,
} from "../service/safeLog";
import type {
  GptHistoryDocument,
  GptHistoryPrompt,
  GptHistoryRouteOptions,
  GptRouteOptions,
} from "../types";

type HistoryRouterOptions = Partial<ModelRouterOptions<GptHistoryDocument>>;

/** Route path of the history CRUD; the sync collection tag is this path without the slash. */
const GPT_HISTORIES_PATH = "/gpt/histories";

/**
 * Only the chat turn writes `pendingAsk`: it holds messages replayed verbatim to the model, so a
 * client must not be able to plant or edit one, including through dotted paths.
 */
const SERVER_ONLY_FIELDS = ["pendingAsk", "conversationId"] as const;

/**
 * `conversationId` links a history to the durable conversation a chat runs on. A client that could
 * write it could point its history at another user's conversation and read or end that chat.
 */
const withoutPendingAsk = (body: unknown): Partial<GptHistoryDocument> =>
  Object.fromEntries(
    Object.entries(body ?? {}).filter(
      ([key]) => !SERVER_ONLY_FIELDS.some((field) => key === field || key.startsWith(`${field}.`))
    )
  );

type OpenApiFragment = Record<string, unknown>;

/** Generated SDKs leave `readOnly` properties out of request types, so clients never send it. */
const READ_ONLY_PENDING_ASK: OpenApiFragment = {
  requestBody: {
    content: {
      "application/json": {
        schema: {properties: {conversationId: {readOnly: true}, pendingAsk: {readOnly: true}}},
      },
    },
  },
};

const isFragment = (value: unknown): value is OpenApiFragment =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A content part without its `gcsKey`, unless the history already stores that key. */
const withKnownGcsKey = (part: unknown, knownKeys: Set<string>): unknown => {
  if (!isFragment(part) || !("gcsKey" in part)) {
    return part;
  }
  if (typeof part.gcsKey === "string" && knownKeys.has(part.gcsKey)) {
    return part;
  }
  const {gcsKey: _dropped, ...rest} = part;
  return rest;
};

const withKnownGcsKeys = (parts: unknown, knownKeys: Set<string>): unknown =>
  Array.isArray(parts) ? parts.map((part) => withKnownGcsKey(part, knownKeys)) : parts;

const promptWithKnownGcsKeys = (prompt: unknown, knownKeys: Set<string>): unknown =>
  isFragment(prompt) && Array.isArray(prompt.content)
    ? {...prompt, content: withKnownGcsKeys(prompt.content, knownKeys)}
    : prompt;

/**
 * One body entry with client-written attachment keys removed. `key` is `prompts` or a dotted path
 * into it, such as `prompts.0.content.1` or `prompts.0.content.1.gcsKey`. Returns undefined to
 * drop the entry.
 */
const promptsEntryWithKnownGcsKeys = (
  key: string,
  value: unknown,
  knownKeys: Set<string>
): unknown => {
  const [, , contentSegment, , field] = key.split(".");
  const depth = key.split(".").length;
  if (depth === 1) {
    return Array.isArray(value)
      ? value.map((prompt) => promptWithKnownGcsKeys(prompt, knownKeys))
      : value;
  }
  if (depth === 2) {
    return promptWithKnownGcsKeys(value, knownKeys);
  }
  if (contentSegment !== "content") {
    return value;
  }
  if (depth === 3) {
    return withKnownGcsKeys(value, knownKeys);
  }
  if (depth === 4) {
    return withKnownGcsKey(value, knownKeys);
  }
  if (depth === 5 && field === "gcsKey") {
    return typeof value === "string" && knownKeys.has(value) ? value : undefined;
  }
  return value;
};

const isPromptsKey = (key: string): boolean => key === "prompts" || key.startsWith("prompts.");

/** The attachment keys the chat turn stored on a history. */
const storedGcsKeys = async (historyId: unknown): Promise<Set<string>> => {
  if (typeof historyId !== "string") {
    return new Set();
  }
  const history = await GptHistory.findById(historyId).select({"prompts.content": 1}).lean();
  return new Set(
    (history?.prompts ?? []).flatMap((prompt) =>
      (prompt.content ?? []).flatMap((part) =>
        part.type !== "text" && part.gcsKey ? [part.gcsKey] : []
      )
    )
  );
};

/**
 * Only the chat turn writes `gcsKey`: a stored key is signed for the model on later turns, so a
 * client may send back keys the history already holds but cannot add new ones.
 */
const withoutClientGcsKeys = async (
  body: Partial<GptHistoryDocument>,
  historyId?: unknown
): Promise<Partial<GptHistoryDocument>> => {
  const entries = Object.entries(body);
  if (!entries.some(([key]) => isPromptsKey(key))) {
    return body;
  }
  const knownKeys = await storedGcsKeys(historyId);
  return Object.fromEntries(
    entries.flatMap(([key, value]) => {
      if (!isPromptsKey(key)) {
        return [[key, value]];
      }
      const kept = promptsEntryWithKnownGcsKeys(key, value, knownKeys);
      return kept === undefined ? [] : [[key, kept]];
    })
  ) as Partial<GptHistoryDocument>;
};

/** The trace ids the chat turn stored on a history's assistant rows. */
const storedTraceIds = async (historyId: unknown): Promise<Set<string>> => {
  if (typeof historyId !== "string") {
    return new Set();
  }
  const history = await GptHistory.findById(historyId).select({"prompts.traceId": 1}).lean();
  return new Set(
    (history?.prompts ?? []).flatMap((prompt) => (prompt.traceId ? [prompt.traceId] : []))
  );
};

const rowWithKnownTraceId = (row: unknown, known: Set<string>): unknown => {
  if (!isFragment(row) || row.traceId === undefined || known.has(String(row.traceId))) {
    return row;
  }
  const {traceId: _dropped, ...rest} = row;
  return rest;
};

/**
 * Only the chat turn writes a row's `traceId` (feedback is recorded against it), so a client may
 * round-trip ids the server stored but never plant a new one, including through dotted paths.
 */
const withoutClientTraceIds = async (
  body: Partial<GptHistoryDocument>,
  historyId?: unknown
): Promise<Partial<GptHistoryDocument>> => {
  const entries = Object.entries(body);
  if (!entries.some(([key]) => isPromptsKey(key))) {
    return body;
  }
  const known = await storedTraceIds(historyId);
  return Object.fromEntries(
    entries.flatMap(([key, value]) => {
      if (key === "prompts") {
        return [
          [key, Array.isArray(value) ? value.map((row) => rowWithKnownTraceId(row, known)) : value],
        ];
      }
      if (/^prompts\.\d+\.traceId$/.test(key)) {
        return [];
      }
      if (/^prompts\.\d+$/.test(key)) {
        return [[key, rowWithKnownTraceId(value, known)]];
      }
      return [[key, value]];
    })
  ) as Partial<GptHistoryDocument>;
};

/** Server-only fields of `pendingAsk`: the paused turn's messages, replayed only to the model. */
const SERVER_ONLY_PENDING_ASK_FIELDS = ["promptIndex", "responseMessages"];

const withoutServerOnlyFields = (pendingAsk: OpenApiFragment): OpenApiFragment =>
  Object.fromEntries(
    Object.entries(pendingAsk).filter(([key]) => !SERVER_ONLY_PENDING_ASK_FIELDS.includes(key))
  );

/** A serialized history as clients receive it: its pending ask without the server-only fields. */
const withClientPendingAsk = (history: unknown): unknown => {
  if (!isFragment(history) || !isFragment(history.pendingAsk)) {
    return history;
  }
  return {...history, pendingAsk: withoutServerOnlyFields(history.pendingAsk)};
};

/**
 * A read history with the owner's stored uploads re-signed, so images saved by an earlier turn
 * (generated or attached) load after their first signed URL expires. Only the owner's own read
 * signs, as `GET /files/*gcsKey` signs only the caller's uploads; an admin read keeps stored URLs.
 */
const withResignedUrls = async ({
  chat,
  history,
  req,
  serialized,
}: {
  chat: GptRouteOptions | undefined;
  history: GptHistoryDocument;
  req: express.Request;
  serialized: unknown;
}): Promise<unknown> => {
  const prompts = (serialized as {prompts?: GptHistoryPrompt[]} | null)?.prompts;
  const readerId = userIdOf(req);
  if (!prompts || !chat?.fileStorageService || !readerId || !history.userId?.equals(readerId)) {
    return serialized;
  }
  return {
    ...(serialized as Record<string, unknown>),
    prompts: await resolveStoredAttachmentUrls(prompts, history.userId, chat.fileStorageService),
  };
};

/** The model's `pendingAsk` schema without the server-only fields, for the OpenAPI spec. */
const clientPendingAskSchema = (): OpenApiFragment => {
  const {properties} = getOpenApiSpecForModel(GptHistory);
  const schema = isFragment(properties.pendingAsk) ? properties.pendingAsk : {};
  const {properties: fields, required, ...rest} = schema;
  return {
    ...rest,
    ...(isFragment(fields) ? {properties: withoutServerOnlyFields(fields)} : {}),
    ...(Array.isArray(required)
      ? {required: required.filter((field) => !SERVER_ONLY_PENDING_ASK_FIELDS.includes(field))}
      : {}),
  };
};

const mergeFragments = (base: OpenApiFragment, extra: OpenApiFragment = {}): OpenApiFragment => {
  const merged = {...base};
  for (const [key, value] of Object.entries(extra)) {
    const current = merged[key];
    merged[key] = isFragment(current) && isFragment(value) ? mergeFragments(current, value) : value;
  }
  return merged;
};

/**
 * preCreate sets `userId` to the caller, so a client such as a watch creates a history with `{}`
 * even when the host validates request bodies against the model. A host's `validation: false`
 * stays off.
 */
const withCallerUserId = (
  validation: HistoryRouterOptions["validation"]
): HistoryRouterOptions["validation"] => {
  if (validation === false) {
    return false;
  }
  const hostValidation = typeof validation === "object" ? validation : {};
  return {
    ...hostValidation,
    excludeFromCreate: [...(hostValidation.excludeFromCreate ?? []), "userId", "conversationId"],
  };
};

const isHarnessBacked = async (historyId: unknown): Promise<boolean> =>
  typeof historyId === "string" &&
  Boolean(await GptHistory.exists({_id: historyId, ...LINKED_HISTORY}));

const userIdOf = (req: express.Request): mongoose.Types.ObjectId | undefined =>
  (req.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;

/** The conversation a history's chat runs on, when the chat is on the durable engine. */
const conversationIdOf = (history: GptHistoryDocument): mongoose.Types.ObjectId | undefined =>
  history.get("conversationId") as mongoose.Types.ObjectId | undefined;

/**
 * The server owns a harness-backed transcript: it is projected from the conversation. A write to
 * `prompts` (other than a row's rating) is dropped with a debug log, not rejected, so an old
 * client or a sync push still gets a 200 and then receives the server's copy back.
 */
const withoutTranscriptWrites = (
  body: Partial<GptHistoryDocument>
): {dropped: string[]; kept: Partial<GptHistoryDocument>} => {
  const dropped: string[] = [];
  const kept = Object.fromEntries(
    Object.entries(body).filter(([key, value]) => {
      if (!isPromptsKey(key) || /^prompts\.\d+\.rating$/.test(key)) {
        return true;
      }
      dropped.push(key);
      return value === undefined;
    })
  ) as Partial<GptHistoryDocument>;
  return {dropped, kept};
};

/** The caller's pending asks, newest first, without the stored messages of the paused turns. */
const listPendingAsks = async (req: express.Request): Promise<PendingAskListItem[]> => {
  const userId = userIdOf(req);
  if (!userId) {
    throw chatError({status: 401, title: "Authentication required"});
  }
  const histories = await GptHistory.find({pendingAsk: {$ne: null}, userId})
    .select({
      "pendingAsk.created": 1,
      "pendingAsk.kind": 1,
      "pendingAsk.simple": 1,
      "pendingAsk.toolCallId": 1,
      "pendingAsk.turnTaskId": 1,
      title: 1,
    })
    .sort({"pendingAsk.created": -1})
    .lean();
  return histories.flatMap(({_id, pendingAsk, title}) =>
    pendingAsk
      ? [
          {
            created: DateTime.fromJSDate(pendingAsk.created).toUTC().toISO() ?? "",
            historyId: _id.toString(),
            kind: pendingAsk.kind,
            simple: pendingAsk.simple,
            ...(title ? {title} : {}),
            ...askIdentityFrame(
              askIdentityOf({
                historyId: _id,
                toolCallId: pendingAsk.toolCallId,
                turnTaskId: pendingAsk.turnTaskId,
              })
            ),
          },
        ]
      : []
  );
};

/** How long a durable headless turn is waited on by default (10 minutes). */
const DEFAULT_HEADLESS_TURN_TIMEOUT_MS = 600_000;

/**
 * The pending ask a button press answers, refused (409) when the press names another turn's ask
 * than the one this history shows: a provider can reuse a call id in a later turn (D55).
 */
const pressedAskOf = ({
  history,
  toolCallId,
  turnTaskId,
}: {
  history: GptHistoryDocument;
  toolCallId: string;
  turnTaskId?: string;
}): NonNullable<GptHistoryDocument["pendingAsk"]> => {
  const {pendingAsk} = history;
  if (
    !pendingAsk ||
    !isSameAsk(
      askIdentityFrame(
        askIdentityOf({
          historyId: history._id,
          toolCallId: pendingAsk.toolCallId,
          turnTaskId: pendingAsk.turnTaskId,
        })
      ),
      {toolCallId, turnTaskId}
    )
  ) {
    throw staleAskError();
  }
  return pendingAsk;
};

/**
 * The answer bound to the turn that asked, as `/gpt/prompt` binds one (D55): the turn the request
 * names, or else the turn of the ask this history waits on when that ask has the answered call id.
 * The conversation then takes the answer only while that turn's call is the one pending.
 */
const answerOfTurn = ({
  answer,
  history,
}: {
  answer: AskResponseWithToolCallId;
  history: GptHistoryDocument;
}): AskResponseWithToolCallId => {
  const {pendingAsk} = history;
  if (answer.turnTaskId || !pendingAsk?.turnTaskId || pendingAsk.toolCallId !== answer.toolCallId) {
    return answer;
  }
  return {...answer, turnTaskId: pendingAsk.turnTaskId};
};

/** The headless turn on the durable engine: the same turn `/gpt/prompt` runs, buffered. */
const runHarnessHeadlessTurn = async ({
  body,
  chat,
  history,
  req,
}: {
  body: TurnRequest;
  chat: GptRouteOptions;
  history: GptHistoryDocument;
  req: express.Request;
}): Promise<TurnResult> => {
  const {askResponse, buttonId, prompt, surface, toolCallId, turnTaskId} = body;
  const historyId = history._id.toString();
  let answer = askResponse ? answerOfTurn({answer: askResponse, history}) : undefined;
  if (buttonId !== undefined && toolCallId !== undefined) {
    const pendingAsk = pressedAskOf({history, toolCallId, turnTaskId});
    const {errors, response} = resolveButtonAnswer({buttonId, card: pendingAsk.simple});
    if (!response) {
      throw chatError({
        code: "UNKNOWN_BUTTON",
        detail: publicDetail("The button is not on the pending ask's simple card. See fields."),
        // The field message quotes the client's button id: never tracked.
        disableExternalErrorTracking: true,
        meta: {fields: errors},
        status: 400,
        title: "Unknown buttonId",
      });
    }
    answer = answerOfTurn({
      answer: {...response, toolCallId, ...(turnTaskId ? {turnTaskId} : {})},
      history,
    });
  }
  const turnBody = answer
    ? {askResponse: answer, historyId, surface}
    : {historyId, prompt, surface};
  // A client that left, or a turn that has not ended (or started, when queued) by the deadline,
  // stops the wait; the turn itself keeps running on the harness either way.
  let isGone = false;
  req.res?.on("close", () => {
    isGone = true;
  });
  const deadline = DateTime.now().plus({
    milliseconds: chat.headlessTurnTimeoutMs ?? DEFAULT_HEADLESS_TURN_TIMEOUT_MS,
  });
  const isPastDeadline = (): boolean => DateTime.now() >= deadline;
  let isDone = false;
  const collected = collectBufferedTurn({
    fallbackHistoryId: historyId,
    run: (sink) =>
      runHarnessChatTurn({
        body: turnBody,
        credentials: chatCredentialsOf(chat),
        isClosed: () => isGone || isPastDeadline(),
        options: chat,
        req,
        sink: {
          ...sink,
          emit: (frame, meta) => {
            if ("done" in frame) {
              isDone = true;
            }
            sink.emit(frame, meta);
          },
        },
      }),
  });
  // The deadline bounds the whole request, preparing the turn included: a host hook that hangs
  // before the turn starts gets the same 504, and whatever it then does runs on unwatched.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => resolve(undefined),
      Math.max(0, deadline.diff(DateTime.now()).toMillis())
    );
  });
  let result: TurnResult | undefined;
  try {
    result = await Promise.race([collected, timedOut]);
  } finally {
    clearTimeout(timer);
  }
  if (!result) {
    collected.catch((error: unknown) => {
      logFailureRef({
        context: {historyId: logToken(historyId)},
        error,
        level: "warn",
        message: "Headless turn failed after its request timed out",
      });
    });
  }
  if (!result || (!isDone && isPastDeadline())) {
    throw chatError({
      detail: publicDetail(
        "The turn keeps running; read its reply from GET /gpt/histories/{id} or resume it with GET /gpt/histories/{id}/stream."
      ),
      status: 504,
      title: "The turn did not finish in time",
    });
  }
  return result;
};

/**
 * Runs one turn of the history. A `buttonId` sends the answer stored on that button of the
 * pending ask's simple card, so a small client never builds an answer itself.
 */
const runHeadlessTurn = async ({
  body,
  chat,
  history,
  req,
}: {
  body: TurnRequest;
  chat: GptRouteOptions;
  history: GptHistoryDocument;
  req: express.Request;
}): Promise<TurnResult> => {
  // Admins pass IsOwner, but a turn speaks as the conversation's owner.
  if (history.userId.toString() !== userIdOf(req)?.toString()) {
    throw chatError({status: 403, title: "Not authorized to access this history"});
  }
  const {askResponse, buttonId, prompt, surface, toolCallId} = body;
  const historyId = history._id.toString();
  // With a harness every turn runs on it: an unlinked history is migrated (or linked) first.
  if (chat.harness) {
    return runHarnessHeadlessTurn({body, chat, history, req});
  }
  if (buttonId === undefined || toolCallId === undefined) {
    return runBufferedChatTurn({
      body: {askResponse, historyId, prompt, surface},
      options: chat,
      req,
    });
  }
  const pendingAsk = pressedAskOf({history, toolCallId, turnTaskId: body.turnTaskId});
  const {errors, response} = resolveButtonAnswer({buttonId, card: pendingAsk.simple});
  if (!response) {
    throw chatError({
      code: "UNKNOWN_BUTTON",
      detail: publicDetail("The button is not on the pending ask's simple card. See fields."),
      // The field message quotes the client's button id: never tracked.
      disableExternalErrorTracking: true,
      meta: {fields: errors},
      status: 400,
      title: "Unknown buttonId",
    });
  }
  return runBufferedChatTurn({
    body: {askResponse: {...response, toolCallId}, historyId, surface},
    options: chat,
    req,
  });
};

/** The headless actions, next to any actions the host adds to `/gpt/histories`. */
const headlessActions = ({
  chat,
  routerOptions,
}: {
  chat: GptRouteOptions;
  routerOptions: HistoryRouterOptions;
}): Pick<HistoryRouterOptions, "collectionActions" | "instanceActions"> => ({
  collectionActions: {
    ...routerOptions.collectionActions,
    pendingAsks: {
      description:
        "The asks the caller's conversations are waiting on, newest first, each with its simple card. Answer one with POST /gpt/histories/{id}/turn.",
      handler: ({req}) =>
        chatOwned({
          historyId: "",
          message: "Listing pending asks failed",
          run: () => listPendingAsks(req),
        }),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
      response: pendingAskListSchema,
      summary: "List the caller's pending asks",
    },
  },
  instanceActions: {
    ...routerOptions.instanceActions,
    turn: {
      body: turnRequestSchema,
      description:
        "Runs one chat turn to completion and returns the reply as JSON, for clients that do not read server-sent events. The turn finishes and is saved even if the client disconnects.",
      handler: ({body, doc, req}) =>
        chatOwned({
          historyId: doc._id,
          message: "Headless turn failed",
          run: () => runHeadlessTurn({body: body as TurnRequest, chat, history: doc, req}),
        }),
      method: "POST",
      permissions: [Permissions.IsOwner],
      response: turnResultSchema,
      summary: "Run a chat turn and return the reply as JSON",
    },
  },
});

const abortRequestSchema = z
  .object({
    reason: z
      .string()
      .optional()
      .describe(
        "Accepted for compatibility and ignored: every Stop records the fixed reason interrupted, so no free text is stored with the task or its trace."
      ),
    scope: z.enum(["foreground", "all"]).optional(),
  })
  .strict();

const abortResultSchema = z.object({
  aborted: z.object({background: z.number(), foreground: z.boolean()}),
});

/** The `abort` action: stops the running turn, and with scope `all` the background tasks too. */
const abortActions = ({
  chat,
  routerOptions,
}: {
  chat: GptRouteOptions;
  routerOptions: HistoryRouterOptions;
}): Pick<HistoryRouterOptions, "instanceActions"> => ({
  instanceActions: {
    ...routerOptions.instanceActions,
    abort: {
      body: abortRequestSchema,
      description:
        "Stops the turn this conversation is running, keeping its partial reply as interrupted. With scope all it also stops every background task the conversation owns. The turn's stream ends with interrupted, then done. Answers 409 when nothing runs.",
      handler: ({body, doc, req}) =>
        chatOwned({
          historyId: doc._id,
          message: "Abort failed",
          run: async () => {
            const harness = chat.harness;
            const conversationId = doc.get("conversationId") as mongoose.Types.ObjectId | undefined;
            if (!harness || !conversationId) {
              throw idleConversationError();
            }
            // The request's free-form `reason` is accepted for compatibility and dropped: it would
            // be stored in the task's outcome and its span, where a trace without the sensitive
            // flag keeps it. Every Stop records the fixed interrupt reason.
            const {scope} = body as z.infer<typeof abortRequestSchema>;
            // An inconsistent link must never stop, or project onto this history, another chat's turn.
            // The conversation is compared with the history's owner, so an admin may stop it too.
            if (
              !(await conversationBelongsTo({
                conversationId,
                historyId: doc._id,
                userId: doc.get("userId") as mongoose.Types.ObjectId | undefined,
              }))
            ) {
              throw chatError({status: 404, title: "Conversation not found"});
            }
            const result = await interruptConversation({
              conversationId,
              harness,
              historyId: doc._id,
              scope,
              userId: userIdOf(req),
              waitMs: chat.interruptWaitMs,
            });
            if (!result.isForegroundAborted && result.background === 0) {
              throw idleConversationError();
            }
            return {
              aborted: {background: result.background, foreground: result.isForegroundAborted},
            };
          },
        }),
      method: "POST",
      permissions: [Permissions.IsOwner],
      response: abortResultSchema,
      summary: "Abort the running turn",
    },
  },
});

/** The `$locals` key a delete's `preDelete` keeps its token under, for its `postDelete`. */
const DELETE_TOKEN_LOCAL = "historyDeleteToken";

/**
 * Closes the conversation linked to `history`, if it belongs to that history and its stored
 * owner: a prompt another request already admitted can neither start a turn nor queue from here
 * on, and the queued ones are dropped. Idempotent. Returns the conversation it closed.
 */
const closeLinkedConversation = async ({
  conversationId,
  deleteToken,
  history,
}: {
  conversationId: mongoose.Types.ObjectId | undefined;
  /** The delete's own token, held in `deletesInFlight` until that delete finishes or fails. */
  deleteToken?: string;
  history: {_id: mongoose.Types.ObjectId};
}): Promise<{conversationId: mongoose.Types.ObjectId} | undefined> => {
  if (!conversationId) {
    return undefined;
  }
  // The route already authorized the caller, so an admin deleting another user's history is
  // checked against that history's owner, not the admin.
  const userId = (history as {userId?: mongoose.Types.ObjectId}).userId;
  if (!(await conversationBelongsTo({conversationId, historyId: history._id, userId}))) {
    return undefined;
  }
  await closeForDelete({conversationId, deleteToken});
  return {conversationId};
};

/**
 * Runs a chat-owned step of a history route or hook: a failure reaches `@terreno/api` (whose
 * error middleware and sync executor log an error's detail and cause and send it to error
 * tracking) only as `publicChatFailure`'s fixed or cause-free error, logged here by ref.
 */
/** The modelRouter options that are callbacks. */
type HistoryCallbackKey = {
  [K in keyof HistoryRouterOptions]-?: NonNullable<HistoryRouterOptions[K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof HistoryRouterOptions];

/**
 * Whether each modelRouter callback of the history router runs inside `withPublicFailures`: every
 * one `@terreno/api` calls on a request or a sync push, whoever wrote it (this package or the
 * host), so its failure reaches the framework's log and error tracking only as
 * `publicChatFailure` makes it (D84). `endpoints` only registers the host's own routes. Listing
 * is exhaustive: a callback `@terreno/api` adds does not compile until it is decided here.
 */
const HISTORY_CALLBACKS = {
  endpoints: false,
  // The OpenAPI middleware the host builds describes routes; it runs no chat step.
  openApi: false,
  postCreate: true,
  postDelete: true,
  postGet: true,
  postList: true,
  postUpdate: true,
  preCreate: true,
  preDelete: true,
  preUpdate: true,
  queryFilter: true,
  responseHandler: true,
  // The history router's own error rewrite (`publicHistoryRouteError`), not a chat step.
  transformError: false,
} as const satisfies Record<HistoryCallbackKey, boolean>;

/** An action config with its handler's failures handed on as `publicChatFailure` makes them. */
const withPublicActionFailures = <C extends {handler: (...args: never[]) => unknown}>(
  actions: Record<string, C> | undefined
): Record<string, C> | undefined =>
  actions
    ? Object.fromEntries(
        Object.entries(actions).map(([name, action]) => [
          name,
          {...action, handler: withPublicFailures(action.handler, "A history action failed")},
        ])
      )
    : undefined;

/**
 * The history router's options with every callback (`HISTORY_CALLBACKS`) and every action's
 * handler wrapped in `withPublicFailures`: the one place a history hook's or action's failure,
 * this package's or the host's, is made safe for the framework.
 */
const withPublicCallbackFailures = <O extends HistoryRouterOptions>(options: O): O => {
  const wrapped: Record<string, unknown> = {...options};
  for (const [key, isWrapped] of Object.entries(HISTORY_CALLBACKS)) {
    const callback = wrapped[key];
    if (isWrapped && typeof callback === "function") {
      wrapped[key] = withPublicFailures(
        callback as (...args: unknown[]) => unknown,
        "A history hook failed"
      );
    }
  }
  return {
    ...(wrapped as O),
    ...(options.collectionActions
      ? {collectionActions: withPublicActionFailures(options.collectionActions)}
      : {}),
    ...(options.instanceActions
      ? {instanceActions: withPublicActionFailures(options.instanceActions)}
      : {}),
  };
};

/**
 * The history router's `transformError`: failures the framework raises outside a callback (the
 * loader's malformed-id 404 quotes the id; a Mongoose validation error's text quotes the written
 * values and its cause carries a stack) are made public before `@terreno/api` logs and captures
 * them (R1). Status, title and the reviewed field errors survive.
 */
const publicHistoryRouteError = (error: Error, isFrameworkRaised: boolean): Error => {
  const apiError = isAPIError(error) ? error : mongooseErrorToAPIError(error);
  // Anything else (the authentication middleware's 401) is left to the app's own handlers, as
  // the router's error middleware leaves it.
  if (!apiError) {
    return error;
  }
  // A host callback's failure was already rebuilt by `withPublicCallbackFailures`, so what is
  // left was raised by `@terreno/api` itself (unless the host's own rewrite replaced it): its
  // title and code are the framework's fixed text. Its detail still passes only when marked.
  return publicChatFailure({
    error: apiError,
    isFrameworkRaised,
    message: "A history request failed",
  });
};

const chatOwned = async <T>({
  historyId,
  message,
  run,
}: {
  historyId: unknown;
  message: string;
  run: () => Promise<T>;
}): Promise<T> => {
  try {
    return await run();
  } catch (error: unknown) {
    throw publicChatFailure({
      context: {historyId: clientIdToken(String(historyId))},
      error,
      message,
    });
  }
};

export const addGptHistoryRoutes = (
  router: express.Router,
  options?: HistoryRouterOptions & GptHistoryRouteOptions
): void => {
  const {chat, openApiOptions, ...routerOptions} = options ?? {};
  const headlessChat = resolveAskKinds(chat?.asks).length > 0 ? chat : undefined;
  if (headlessChat) {
    assertNoReservedToolNames(headlessChat.tools);
  }
  // The three-argument form registers the collection, so SyncApp serves it to @terreno/syncdb
  // clients as the `gpt/histories` collection on the caller's owner stream.
  const registration = modelRouter(
    GPT_HISTORIES_PATH,
    GptHistory,
    withPublicCallbackFailures({
      ...openApiOptions,
      ...routerOptions,
      ...(headlessChat ? headlessActions({chat: headlessChat, routerOptions}) : {}),
      ...(chat?.harness
        ? abortActions({
            chat,
            routerOptions: {
              ...routerOptions,
              ...(headlessChat ? headlessActions({chat: headlessChat, routerOptions}) : {}),
            },
          })
        : {}),
      openApiExtraModelProperties: {
        ...routerOptions.openApiExtraModelProperties,
        pendingAsk: clientPendingAskSchema(),
      },
      openApiOverwrite: {
        ...routerOptions.openApiOverwrite,
        create: mergeFragments(READ_ONLY_PENDING_ASK, routerOptions.openApiOverwrite?.create),
        update: mergeFragments(READ_ONLY_PENDING_ASK, routerOptions.openApiOverwrite?.update),
      },
      permissions: {
        create: [Permissions.IsAuthenticated],
        delete: [Permissions.IsOwner],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsOwner],
        update: [Permissions.IsOwner],
      },
      postCreate: async (history, req): Promise<void> => {
        await routerOptions.postCreate?.(history, req);
        if (!chat?.harness || !history.prompts?.length) {
          return;
        }
        const {harness} = chat;
        // A history created with a transcript moves to the durable engine at once, in one
        // transaction. The create has already committed (and a sync push is already acknowledged),
        // so a failed move does not fail it: a retry would create a second chat. The history stays
        // unlinked, which every harness send moves first (`migrateOnDemand`), so nothing runs on it
        // before it moves.
        try {
          const conversationId = await migrateOnDemand({harness, historyId: history._id});
          if (conversationId) {
            await linkHistory({conversationId, historyId: history._id});
            // The response (and the sync delta of the link's own write) shows the linked history.
            history.set("conversationId", conversationId);
          }
        } catch (error: unknown) {
          logFailureRef({
            context: {historyId: logToken(String(history._id))},
            error,
            message: "Could not move a new history to the durable engine; its first send will",
          });
        }
      },
      postDelete: async (req, history): Promise<void> => {
        // The stored link decides, not whether this instance runs a harness: during a rollback or a
        // mixed deployment, an instance on the legacy engine still deletes the linked conversation.
        // Read again after the soft delete: a first send may have linked the history between the
        // delete's read and its write, and that conversation is closed too (D58). A link after the
        // soft delete is refused by its own filter. A raw read: isDeletedPlugin hides the history
        // this request just soft deleted from every model query.
        await chatOwned({
          historyId: history._id,
          message: "Could not close a deleted history's chat",
          run: async () => {
            const stored = await GptHistory.collection.findOne(
              {_id: history._id},
              {projection: {conversationId: 1}}
            );
            const deleteToken = history.$locals?.[DELETE_TOKEN_LOCAL];
            const conversationId = (
              await closeLinkedConversation({
                conversationId:
                  (stored?.conversationId as mongoose.Types.ObjectId | undefined) ??
                  conversationIdOf(history),
                deleteToken: typeof deleteToken === "string" ? deleteToken : newDeleteToken(),
                history,
              })
            )?.conversationId;
            if (!conversationId) {
              return;
            }
            // The delete's token stays on the conversation until this finishes, so a process that
            // exits part way leaves a record a later delete's sweep finishes from.
            await finishChatDelete({
              chat,
              conversationId,
              historyId: history._id,
              userId: userIdOf(req),
            });
          },
        });
        // Any delete also finishes, in a bounded batch, the deletes other processes abandoned. It runs
        // detached: stopping other users' chats can take seconds each, and the user's own delete
        // never waits on them. It never throws; the catch only keeps a failure out of the process.
        void finishAbandonedChatDeletes({chat}).catch((error: unknown) => {
          logFailureRef({error, message: "Could not look for abandoned chat deletes"});
        });
        // The host's hook runs once the chat is closed, so its failure cannot leave it open.
        await routerOptions.postDelete?.(req, history);
      },
      // After the host's options: a host's own rewrite runs first, and whatever it returns is
      // still made public before the framework logs and captures it.
      transformError: (error: Error): Error => {
        const hostError = routerOptions.transformError?.(error) ?? error;
        // An error the host's own rewrite built is the host's text, not the framework's.
        return publicHistoryRouteError(hostError, hostError === error);
      },
      ...(routerOptions.postUpdate ? {postUpdate: routerOptions.postUpdate} : {}),
      preCreate: async (body, req): Promise<GptHistoryDocument> => {
        const kept = await chatOwned({
          historyId: "",
          message: "Could not check a new history's client-sent fields",
          run: async () =>
            withoutClientTraceIds(await withoutClientGcsKeys(withoutPendingAsk(body))),
        });
        return {...kept, userId: (req.user as {_id: unknown})?._id} as GptHistoryDocument;
      },
      preDelete: async (history, req) => {
        const kept = routerOptions.preDelete
          ? await routerOptions.preDelete(history, req)
          : history;
        if (!kept) {
          return kept;
        }
        // The chat closes before the history is deleted, so no crash or host hook failure after
        // the soft delete can leave a deleted chat whose conversation still takes or starts
        // prompts. A database failure here is retryable, and its text stays out of the response.
        let closed: Awaited<ReturnType<typeof closeLinkedConversation>>;
        const deleteToken = newDeleteToken();
        try {
          closed = await closeLinkedConversation({
            conversationId: conversationIdOf(history),
            deleteToken,
            history,
          });
        } catch (error: unknown) {
          logFailureRef({
            context: {historyId: logToken(String(history._id))},
            error,
            message: "Could not close a chat's conversation before deleting its history",
          });
          throw chatError({
            code: "delete-close-failed",
            status: 503,
            title: "The chat could not be deleted right now; try again",
          });
        }
        // A soft delete that then fails (a 409, a write error) takes its token back, and reopens
        // the chat when no other delete is in flight. Its queued prompts stay dropped; their
        // streams already ended.
        // postDelete closes the chat again under the same token, so whatever it closes is
        // found by the abandoned-delete sweep if the process is lost before the cleanup ends.
        history.$locals[DELETE_TOKEN_LOCAL] = deleteToken;
        if (closed) {
          const {conversationId} = closed;
          setFailedSoftDeleteUndo(history, () =>
            releaseDeleteTokens({
              conversationId,
              deleteTokens: [deleteToken],
              historyId: history._id,
            })
          );
          // A delete stalled past any delete's age may have had its token released by a prompt
          // that reopened the chat: it then deletes nothing, rather than tombstone a chat in use.
          setSoftDeleteFence(history, async () => {
            if (!(await renewDeleteToken({conversationId, deleteToken}))) {
              throw chatError({
                code: "delete-superseded",
                status: 409,
                title: "The chat was reopened while it was being deleted; try again",
              });
            }
          });
        }
        return kept;
      },
      preUpdate: async (body, req): Promise<GptHistoryDocument> => {
        const update = await chatOwned({
          historyId: req.params.id,
          message: "Could not check a history update's client-sent fields",
          run: async () => {
            let checked = await withoutClientTraceIds(
              await withoutClientGcsKeys(withoutPendingAsk(body), req.params.id),
              req.params.id
            );
            // A linked transcript is the server's on every instance, with or without a harness.
            if (await isHarnessBacked(req.params.id)) {
              const {dropped, kept} = withoutTranscriptWrites(checked);
              if (dropped.length > 0) {
                aiLog.debug("Dropped transcript writes to a harness-backed history", {
                  // A count, never the paths: a sync push names its own fields, any text.
                  fieldCount: dropped.length,
                  historyId: clientIdToken(String(req.params.id)),
                });
                checked = kept;
                // The update's own save claims a sync seq even when nothing else changed, so the
                // pushing client gets the server's transcript back in the delta its ack arms. It
                // is part of the update's commit: an update a host hook refuses or a stale base
                // rejects writes nothing, and a failed one fails the update, whose retry corrects.
                forceSyncSeqOnUpdate(req);
              }
            }
            return checked;
          },
        });
        // A host hook that returns null still refuses the update; modelRouter checks the value.
        return (
          routerOptions.preUpdate ? await routerOptions.preUpdate(update, req) : update
        ) as GptHistoryDocument;
      },
      queryFields: ["userId", "projectId"],
      queryFilter: (user) => ({userId: user?.id}),
      responseHandler: async (value, method, req, handlerOptions) => {
        const hostHandler = routerOptions.responseHandler ?? defaultResponseHandler;
        const serialized = await hostHandler(
          value,
          method as Parameters<typeof defaultResponseHandler>[1],
          req,
          handlerOptions
        );
        if (Array.isArray(serialized)) {
          return serialized.map(withClientPendingAsk) as JSONValue;
        }
        const resigned =
          method === "read"
            ? await chatOwned({
                historyId: (value as GptHistoryDocument)._id,
                message: "Could not sign a history's file URLs",
                run: () =>
                  withResignedUrls({chat, history: value as GptHistoryDocument, req, serialized}),
              })
            : serialized;
        return withClientPendingAsk(resigned) as JSONValue;
      },
      sort: "-updated",
      sync: {scope: {field: "userId", type: "owner"}},
      validation: withCallerUserId(routerOptions.validation),
    })
  );
  router.use(registration.path, registration.router);
};
