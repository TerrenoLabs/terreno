import {
  APIError,
  defineRoutes,
  ForbiddenError,
  logger,
  NotFoundError,
  Permissions,
  type RawExpress,
  stream,
  type User,
} from "@terreno/api";
import type express from "express";
import {Duration, type DurationLike} from "luxon";
import mongoose from "mongoose";
import {mountObservabilityRoutes} from "../../observability/routes/observabilityRouteAccess";
import type {HarnessEventDocument} from "../../types/harness";
import {harnessError} from "../errors";
import type {HarnessEventHub} from "../eventHub";
import {eventBody, taskStreamOf} from "../events";
import {registerHarnessConversation} from "../models/harnessConversation";
import {registerHarnessEvent} from "../models/harnessEvent";
import {registerHarnessTask} from "../models/harnessTask";

/** Events read per replay query. */
const REPLAY_PAGE_SIZE = 500;

/** The event fields an SSE frame needs, as read from Mongo or a change stream. */
type StreamedEvent = Pick<HarnessEventDocument, "created" | "payload" | "seq" | "taskId" | "type">;

/** Whether `user` owns a record (its `userId`) or is an admin. */
export const isOwnerOrAdmin = (
  user: User | undefined,
  record: {userId?: mongoose.Types.ObjectId | string | null}
): boolean =>
  Boolean(user?.admin) ||
  (Boolean(user && record.userId) && String(record.userId) === String(user?.id ?? user?._id));

/**
 * The last event the client has: the `Last-Event-ID` header a reconnecting `EventSource`
 * sends, else the `after` query parameter, else 0 (from the start).
 */
const resumeAfter = ({
  headers,
  query,
}: {
  headers: Record<string, string>;
  query: Record<string, unknown>;
}): number => {
  const header = headers["last-event-id"];
  const raw = header !== undefined && header !== "" ? header : query.after;
  if (raw === undefined || raw === "") {
    return 0;
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new APIError({
      detail: "Last-Event-ID and after must be a non-negative integer event seq",
      status: 400,
      title: "Invalid event id",
    });
  }
  return Number(raw);
};

const sseFrame = (event: StreamedEvent): string =>
  `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(eventBody(event))}\n\n`;

/**
 * Serve one SSE stream as frames: subscribe to the shared tail, replay stored events after the
 * client's last one, then send what the tail delivered and keeps delivering. Registering
 * before the replay query means every event is in the replay, the tail, or both; frames
 * are deduplicated by `seq`, so the client receives each event once, in order. Leaving the
 * generator (the client went away) unsubscribes from the tail.
 */
async function* eventFrames({
  after,
  filter,
  heartbeat,
  hub,
  scope,
  signal,
}: {
  after: number;
  filter: Record<string, unknown>;
  heartbeat: Duration;
  hub: HarnessEventHub;
  scope: {streamId: string; taskId?: string};
  /** Wakes the generator so it can end at once when the client leaves. */
  signal: {isClosed: boolean; onClose: (listener: () => void) => void};
}): AsyncGenerator<string> {
  const model = registerHarnessEvent();
  let lastSeq = after;
  let isReplaying = true;
  let isFailed = false;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    wake?.();
    wake = undefined;
  };
  signal.onClose(notify);
  const ready: string[] = [];
  const buffered: StreamedEvent[] = [];
  const send = (event: StreamedEvent): void => {
    if (event.seq <= lastSeq) {
      return;
    }
    lastSeq = event.seq;
    ready.push(sseFrame(event));
    notify();
  };
  const unsubscribe = await hub.subscribe({
    ...scope,
    // During the replay, tail events wait in `buffered`.
    deliver: (event) => (isReplaying ? buffered.push(event) : send(event)),
    // Ends the stream; the client reconnects with Last-Event-ID and resumes where it stopped.
    fail: (error) => {
      logger.warn(`Harness event stream tail failed; closing: ${String(error)}`);
      isFailed = true;
      notify();
    },
  });
  try {
    if (signal.isClosed) {
      return;
    }
    let page: StreamedEvent[];
    try {
      do {
        page = await model
          .find({...filter, seq: {$gt: lastSeq}})
          .sort({seq: 1})
          .limit(REPLAY_PAGE_SIZE)
          .lean<StreamedEvent[]>();
        page.forEach(send);
        yield* ready.splice(0);
      } while (page.length === REPLAY_PAGE_SIZE && !signal.isClosed);
    } catch (error: unknown) {
      logger.warn(`Harness event stream replay failed; closing: ${String(error)}`);
      return;
    }
    isReplaying = false;
    buffered.sort((left, right) => left.seq - right.seq);
    buffered.splice(0).forEach(send);
    while (!signal.isClosed) {
      yield* ready.splice(0);
      if (isFailed || signal.isClosed) {
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, heartbeat.toMillis());
      });
      clearTimeout(timer);
      if (ready.length === 0 && !isFailed && !signal.isClosed) {
        yield ": heartbeat\n\n";
      }
    }
  } finally {
    unsubscribe();
  }
}

/** Whether the client is gone, from the Express response when there is one. */
const clientSignal = (raw: RawExpress | undefined) => {
  const listeners: Array<() => void> = [];
  const state = {
    // A client can be gone before the handler runs: the close event has already fired.
    isClosed: Boolean(raw?.res.destroyed || raw?.req.socket?.destroyed),
    onClose: (listener: () => void) => {
      listeners.push(listener);
    },
  };
  raw?.res.on("close", () => {
    state.isClosed = true;
    for (const listener of listeners) {
      listener();
    }
  });
  return state;
};

/**
 * The 403 these routes answered with as modelRouter instance actions: the same catalog code,
 * title and meta, so clients that match on `action-access-denied` keep working.
 */
export const actionAccessDenied = ({
  detail,
  method,
  model,
}: {
  detail: string;
  method: "create" | "update";
  model: string;
}): ForbiddenError =>
  new ForbiddenError({
    code: "action-access-denied",
    detail,
    meta: {action: method.toUpperCase(), model},
    title: "Access denied",
  });

export const loadOr404 = async <T extends {userId?: mongoose.Types.ObjectId}>(
  find: (id: string) => Promise<T | null>,
  id: string | undefined,
  label: string
): Promise<T> => {
  const found = id && mongoose.isValidObjectId(id) ? await find(id) : null;
  if (!found) {
    throw new NotFoundError(`${label} not found`);
  }
  return found;
};

/**
 * Mount the SSE routes `GET {basePath}/conversations/:id/events` and
 * `GET {basePath}/tasks/:id/events`. Each answers with `stream(...)`, a long-lived stream of
 * frames rather than a JSON document.
 */
export const addHarnessEventRoutes = (
  router: express.IRouter,
  {
    basePath,
    heartbeatInterval,
    hub,
  }: {basePath: string; heartbeatInterval?: DurationLike; hub: HarnessEventHub}
): void => {
  const heartbeat = Duration.fromDurationLike(heartbeatInterval ?? {seconds: 15});
  if (heartbeat.toMillis() <= 0) {
    throw harnessError({
      detail: "HarnessApp heartbeatInterval must be positive",
      kind: "configInvalid",
    });
  }

  const assertCanRead = (user: unknown, record: {userId?: mongoose.Types.ObjectId}): void => {
    if (!isOwnerOrAdmin(user as User | undefined, record)) {
      throw new ForbiddenError("Only the owner or an admin may read this event stream");
    }
  };

  const table = defineRoutes(basePath, {
    "GET /conversations/:id/events": {
      handler: async (ctx) => {
        const conversation = await loadOr404(
          (id) => registerHarnessConversation().findOneOrNone({_id: id}),
          ctx.params.id,
          "Conversation"
        );
        assertCanRead(ctx.user, conversation);
        const after = resumeAfter({headers: ctx.headers, query: (ctx.query ?? {}) as never});
        ctx.raw?.req.socket.setTimeout(0);
        return stream(
          eventFrames({
            after,
            filter: {streamId: conversation._id},
            heartbeat,
            hub,
            scope: {streamId: String(conversation._id)},
            signal: clientSignal(ctx.raw),
          }),
          {format: "sse-raw"}
        );
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "GET /tasks/:id/events": {
      handler: async (ctx) => {
        const task = await loadOr404(
          (id) => registerHarnessTask().findOneOrNone({_id: id}),
          ctx.params.id,
          "Task"
        );
        assertCanRead(ctx.user, task);
        const after = resumeAfter({headers: ctx.headers, query: (ctx.query ?? {}) as never});
        // The tree's stream, narrowed to this task and the tasks below it.
        const {streamId} = taskStreamOf(task);
        ctx.raw?.req.socket.setTimeout(0);
        return stream(
          eventFrames({
            after,
            filter: {streamId, taskPath: task._id},
            heartbeat,
            hub,
            scope: {streamId: String(streamId), taskId: String(task._id)},
            signal: clientSignal(ctx.raw),
          }),
          {format: "sse-raw"}
        );
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountObservabilityRoutes(router, table);
};
