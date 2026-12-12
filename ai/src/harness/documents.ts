import {DateTime} from "luxon";
import mongoose, {type ClientSession} from "mongoose";
import {createSpans, createTrace} from "../observability/spanContent";
import {publicDetail} from "../service/safeLog";
import type {
  AnyHarnessDocDefinition,
  HarnessDocAccessor,
  HarnessDocDefinition,
  HarnessDocDefinitionInput,
  HarnessDocHandle,
  HarnessDocLoader,
  HarnessDocReader,
  HarnessDocsTransaction,
  HarnessDocsWriter,
  HarnessTaskDocument,
} from "../types/harness";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import type {HarnessModels} from "./commit";
import {HarnessDefinitionError} from "./definitionError";
import {HARNESS_ERRORS, harnessError} from "./errors";
import {appendEvents, appendTaskEvents} from "./events";
import {inTransaction} from "./transaction";

/** Registered documents, by kind. */
export type HarnessDocRegistry = Map<string, AnyHarnessDocDefinition>;

/** One document write waiting for its commit. Plain JSON, so a tool task can carry it. */
export interface StagedDocWrite {
  kind: string;
  /** Revision the value was loaded at; the write commits only if the document is still there. */
  revision?: number;
  scopeId: string;
  value: unknown;
}

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const DOC_SCOPES = new Set(["conversation", "task"]);
const DOC_HISTORIES = new Set(["latest", "rewindable"]);
const DOC_FORKS = new Set(["asOf", "current", "fresh"]);

/**
 * Define a document: a typed value kept beside the transcript. It is written only inside
 * a commit (`rt.commit({docs})`, or a tool's `api.doc`), so it commits, rolls back, and
 * emits `doc.updated` with the rows around it. List it in `Harness.open({registry})`.
 */
export const defineDoc = <T>(input: HarnessDocDefinitionInput<T>): HarnessDocDefinition<T> => {
  const where = `defineDoc("${input?.kind}")`;
  if (typeof input?.kind !== "string" || !input.kind.trim()) {
    throw new HarnessDefinitionError("defineDoc: kind must be a non-empty string");
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new HarnessDefinitionError(`${where}: version must be a positive integer`);
  }
  if (!DOC_SCOPES.has(input.scope)) {
    throw new HarnessDefinitionError(`${where}: scope must be "conversation" or "task"`);
  }
  if (!DOC_HISTORIES.has(input.history)) {
    throw new HarnessDefinitionError(`${where}: history must be "latest" or "rewindable"`);
  }
  if (!DOC_FORKS.has(input.fork)) {
    throw new HarnessDefinitionError(`${where}: fork must be "asOf", "current" or "fresh"`);
  }
  if (input.fork === "asOf" && input.history !== "rewindable") {
    throw new HarnessDefinitionError(
      `${where}: fork "asOf" needs history "rewindable"; a "latest" document keeps no past values`
    );
  }
  if (typeof input.initial !== "function" || typeof input.schema?.safeParse !== "function") {
    throw new HarnessDefinitionError(`${where}: initial and schema are required`);
  }
  return Object.freeze({...input, entryKind: "doc" as const});
};

const keyOf = (kind: string, scopeId: string): string => `${kind}\u0000${scopeId}`;

/** The registered definition for `kind`, or a `harness-doc-not-registered` error. */
const requireDefinition = (docs: HarnessDocRegistry, kind: string): AnyHarnessDocDefinition => {
  const found = docs.get(kind);
  if (!found) {
    throw harnessError({
      detail: `harness-doc-not-registered: document "${kind}" is not in this harness registry`,
      kind: "docNotRegistered",
    });
  }
  return found;
};

const requireScopeId = (kind: string, scopeId: unknown): string => {
  if (typeof scopeId !== "string" || !scopeId) {
    throw harnessError({
      detail: `Document "${kind}" needs a non-empty string scopeId`,
      kind: "invalidRequest",
    });
  }
  return scopeId;
};

const readDocState = async ({
  definition,
  docs,
  models,
  scopeId,
}: {
  definition: HarnessDocDefinition<unknown>;
  docs: HarnessDocRegistry;
  models: HarnessModels;
  scopeId: string;
}): Promise<{revision: number; value: unknown}> => {
  const registered = requireDefinition(docs, definition.kind);
  const id = requireScopeId(definition.kind, scopeId);
  const row = await models.doc.findOneOrNone({kind: registered.kind, scopeId: id});
  return row
    ? {revision: row.revision ?? 0, value: row.value}
    : {revision: 0, value: registered.initial()};
};

/** The latest committed value of a document; `initial()` when it was never written. */
export const createDocReader = ({
  docs,
  models,
}: {
  docs: HarnessDocRegistry;
  models: HarnessModels;
}): HarnessDocReader => {
  return (async (definition: HarnessDocDefinition<unknown>, scopeId: string) =>
    (await readDocState({definition, docs, models, scopeId})).value) as HarnessDocReader;
};

interface HandleState {
  isLoaded: boolean;
  isStaged: boolean;
  /** Revision the loaded value came from; only set by `load`. */
  revision?: number;
  value?: unknown;
}

/**
 * Collects document writes for one commit. `set` validates against the schema right away,
 * so a bad value fails the caller before anything commits; nothing touches Mongo until
 * `applyDocWrites` runs inside the commit's transaction.
 */
export const createDocStager = ({
  docs,
  models,
}: {
  docs: HarnessDocRegistry;
  models: HarnessModels;
}): HarnessDocsTransaction & {writes: () => StagedDocWrite[]} => {
  const states = new Map<string, HandleState>();
  const stateOf = (kind: string, scopeId: string): HandleState => {
    const key = keyOf(kind, scopeId);
    const existing = states.get(key);
    if (existing) {
      return existing;
    }
    const created: HandleState = {isLoaded: false, isStaged: false};
    states.set(key, created);
    return created;
  };

  const doc: HarnessDocAccessor = <T>(
    definition: HarnessDocDefinition<T>,
    scopeId: string
  ): HarnessDocHandle<T> => {
    const registered = requireDefinition(docs, definition.kind);
    const id = requireScopeId(registered.kind, scopeId);
    const state = stateOf(registered.kind, id);
    const get = (): T => {
      if (!state.isStaged && !state.isLoaded) {
        throw harnessError({
          detail: `Document "${registered.kind}" is not loaded; await load(...) before get or update`,
          kind: "invalidRequest",
        });
      }
      return state.value as T;
    };
    const set = (value: T): void => {
      const parsed = registered.schema.safeParse(value);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; ");
        throw harnessError({
          detail: `Document "${registered.kind}" rejected the value: ${issues}`,
          kind: "invalidRequest",
        });
      }
      state.value = parsed.data;
      state.isStaged = true;
    };
    return {get, set, update: (fn) => set(fn(get()))};
  };

  const load: HarnessDocLoader = async <T>(
    definition: HarnessDocDefinition<T>,
    scopeId: string
  ): Promise<HarnessDocHandle<T>> => {
    const handle = doc(definition, scopeId);
    const state = stateOf(definition.kind, scopeId);
    if (!state.isStaged && !state.isLoaded) {
      const read = await readDocState({definition, docs, models, scopeId});
      state.value = read.value;
      state.revision = read.revision;
      state.isLoaded = true;
    }
    return handle;
  };

  const writes = (): StagedDocWrite[] => {
    const out: StagedDocWrite[] = [];
    for (const [key, state] of states) {
      if (!state.isStaged) {
        continue;
      }
      const [kind, scopeId] = key.split("\u0000") as [string, string];
      out.push({
        kind,
        ...(state.revision === undefined ? {} : {revision: state.revision}),
        scopeId,
        value: state.value,
      });
    }
    return out;
  };

  return {doc, load, writes};
};

/** Run a commit's `docs` callback and return what it staged. Throws before anything commits. */
export const stageDocWrites = async ({
  docs,
  models,
  writer,
}: {
  docs: HarnessDocRegistry;
  models: HarnessModels;
  writer: HarnessDocsWriter;
}): Promise<StagedDocWrite[]> => {
  const stager = createDocStager({docs, models});
  await writer({doc: stager.doc, load: stager.load});
  return stager.writes();
};

/**
 * The staged writes whose document is no longer at the revision they were loaded at.
 * Reads through `session`, so inside a transaction it sees the state the commit will write
 * over. A write staged without `load` has no revision and is never stale.
 */
export const findStaleDocWrites = async ({
  models,
  session,
  writes,
}: {
  models: HarnessModels;
  session: ClientSession;
  writes: ReadonlyArray<StagedDocWrite>;
}): Promise<StagedDocWrite[]> => {
  const stale: StagedDocWrite[] = [];
  for (const write of writes) {
    if (write.revision === undefined) {
      continue;
    }
    const [row] = await models.doc
      .find({kind: write.kind, scopeId: write.scopeId}, {revision: 1}, {session})
      .limit(1);
    if ((row?.revision ?? 0) !== write.revision) {
      stale.push(write);
    }
  }
  return stale;
};

/** Whether `error` is the `harness-doc-conflict` a stale document write throws. */
export const isDocConflictError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as {code?: unknown}).code === HARNESS_ERRORS.docConflict.code;

/**
 * Upsert staged documents and append one `doc.updated` event each, inside the commit's
 * transaction. `seq` is the conversation's message seq (conversation scope) or the task's
 * step (task scope) unless `seq` is given. Call after the commit's message writes.
 */
export const applyDocWrites = async ({
  docs,
  models,
  seq,
  session,
  task,
  writes,
}: {
  docs: HarnessDocRegistry;
  models: HarnessModels;
  seq?: number;
  session: ClientSession;
  task?: HarnessTaskDocument;
  writes: ReadonlyArray<StagedDocWrite>;
}): Promise<void> => {
  const stale = await findStaleDocWrites({models, session, writes});
  if (stale.length > 0) {
    throw harnessError({
      detail: `Document ${stale.map((write) => `"${write.kind}" (${write.scopeId})`).join(", ")} changed since it was loaded; load it again and redo the change`,
      kind: "docConflict",
    });
  }
  const now = DateTime.now().toJSDate();
  for (const write of writes) {
    const definition = requireDefinition(docs, write.kind);
    const isConversation = definition.scope === "conversation";
    // Event streams are keyed by ObjectId; any other scope id reports on the task's stream.
    let stamped = seq ?? task?.step ?? 0;
    if (isConversation && seq === undefined) {
      // A scope id that is not an ObjectId names no conversation, so its seq stays 0.
      const [conversation] = !OBJECT_ID_PATTERN.test(write.scopeId)
        ? []
        : await models.conversation.find({_id: write.scopeId}, {seq: 1}, {session}).limit(1);
      stamped = conversation?.seq ?? 0;
    } else if (!isConversation) {
      // A task-scoped version is stamped on the timeline of the task it names, which is not
      // always the committing task (a turn commits its tools' documents) and never a
      // transcript seq.
      const [scopeTask] =
        task && String(task._id) === write.scopeId
          ? [task]
          : !OBJECT_ID_PATTERN.test(write.scopeId)
            ? []
            : await models.task.find({_id: write.scopeId}, {step: 1}, {session}).limit(1);
      stamped = scopeTask?.step ?? task?.step ?? 0;
    }
    await models.doc.updateOne(
      {kind: write.kind, scopeId: write.scopeId},
      {
        $inc: {revision: 1},
        $set: {
          seq: stamped,
          updated: now,
          value: write.value,
          version: definition.version,
        },
        $setOnInsert: {created: now},
      },
      {session, upsert: true}
    );
    if (definition.history === "rewindable") {
      await models.docVersion.create(
        [
          {
            created: now,
            kind: write.kind,
            scopeId: write.scopeId,
            seq: stamped,
            value: write.value,
          },
        ],
        {session}
      );
    }
    const event = {
      payload: {kind: write.kind, scopeId: write.scopeId, seq: stamped},
      type: HARNESS_EVENT_TYPES.docUpdated,
    };
    if (isConversation && OBJECT_ID_PATTERN.test(write.scopeId)) {
      await appendEvents({events: [event], models, session, streamId: write.scopeId});
    } else {
      if (!task) {
        throw harnessError({
          detail: `Document "${write.kind}" is task-scoped and needs its task to commit`,
          kind: "invalidRequest",
        });
      }
      await appendTaskEvents({events: [event], models, session, task});
    }
  }
};

const requireRewindable = ({
  definition,
  docs,
}: {
  definition: HarnessDocDefinition<unknown>;
  docs: HarnessDocRegistry;
}): AnyHarnessDocDefinition => {
  const registered = requireDefinition(docs, definition.kind);
  if (registered.history !== "rewindable") {
    throw harnessError({
      detail: `harness-doc-not-rewindable: document "${registered.kind}" has history "latest"`,
      kind: "docNotRewindable",
    });
  }
  return registered;
};

/** Recorded versions of a rewindable document, highest seq first. */
export const listDocHistory = async <T>({
  definition,
  docs,
  limit,
  models,
  scopeId,
}: {
  definition: HarnessDocDefinition<T>;
  docs: HarnessDocRegistry;
  limit?: number;
  models: HarnessModels;
  scopeId: string;
}): Promise<Array<{created: Date; seq: number; value: T}>> => {
  const registered = requireRewindable({definition, docs});
  const id = requireScopeId(registered.kind, scopeId);
  const query = models.docVersion
    .find({kind: registered.kind, scopeId: id})
    .sort({_id: -1, seq: -1})
    .lean();
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows
    .sort((a, b) => b.seq - a.seq || String(b._id).localeCompare(String(a._id)))
    .map((row) => ({created: row.created, seq: row.seq, value: row.value as T}));
};

/**
 * Set a rewindable document to the latest version with `seq <= toSeq` (or `initial()`),
 * record it as a new version, and record a `doc.rewind` CHAIN span, all in one transaction.
 */
export const rewindDocument = async <T>({
  definition,
  docs,
  models,
  options,
  scopeId,
}: {
  definition: HarnessDocDefinition<T>;
  docs: HarnessDocRegistry;
  models: HarnessModels;
  options: {reason: string; toSeq: number; userId: string};
  scopeId: string;
}): Promise<T> => {
  const registered = requireRewindable({definition, docs});
  const id = requireScopeId(registered.kind, scopeId);
  if (!Number.isFinite(options.toSeq)) {
    throw harnessError({
      detail: publicDetail("rewindDoc: toSeq must be a number"),
      kind: "invalidRequest",
    });
  }
  const [target] = await models.docVersion
    .find({kind: registered.kind, scopeId: id, seq: {$lte: options.toSeq}})
    .sort({_id: -1, seq: -1})
    .limit(1)
    .lean();
  const value = (target ? target.value : registered.initial()) as T;
  const task =
    registered.scope === "task" ? await models.task.findExactlyOne({_id: id}) : undefined;
  const startedAt = DateTime.now();
  await inTransaction(async (session) => {
    await applyDocWrites({
      docs,
      models,
      session,
      task,
      writes: [{kind: registered.kind, scopeId: id, value}],
    });
    // The rewind belongs to no task, so it gets a trace of its own.
    const traceId = new mongoose.Types.ObjectId();
    // A rewind belongs to no conversation or model call: its records hold ids, a seq and the
    // operator's reason, so no call's sensitivity applies.
    await createTrace({
      model: models.trace,
      redactContent: false,
      session,
      trace: {
        _id: traceId,
        input: {kind: registered.kind, scopeId: id},
        name: "doc.rewind",
        startedAt: startedAt.toJSDate(),
        status: "ok",
      },
    });
    await createSpans({
      model: models.span,
      redactContent: false,
      session,
      spans: [
        {
          endedAt: DateTime.now().toJSDate(),
          input: {
            decidedBy: options.userId,
            kind: registered.kind,
            reason: options.reason,
            scopeId: id,
            toSeq: options.toSeq,
          },
          kind: "CHAIN",
          name: "doc.rewind",
          startedAt: startedAt.toJSDate(),
          startOffsetMs: 0,
          status: "ok",
          traceId,
        },
      ],
    });
  });
  return value;
};

/**
 * Give a new fork its starting documents, inside the fork's transaction. Per conversation
 * document with a parent value: `asOf` copies the latest recorded version at or before
 * `atSeq`, `current` the parent's latest value, `fresh` nothing. Copies are stamped at
 * `atSeq` and never touch the parent's rows or history.
 */
export const copyDocsToFork = async ({
  atSeq,
  childId,
  docs,
  models,
  parentId,
  session,
}: {
  atSeq: number;
  childId: string;
  docs: HarnessDocRegistry;
  models: HarnessModels;
  parentId: string;
  session: ClientSession;
}): Promise<void> => {
  const writes: StagedDocWrite[] = [];
  for (const definition of docs.values()) {
    if (definition.scope !== "conversation" || definition.fork === "fresh") {
      continue;
    }
    const target = {kind: definition.kind, scopeId: parentId};
    const source =
      definition.fork === "asOf"
        ? (
            await models.docVersion
              .find({...target, seq: {$lte: atSeq}}, null, {session})
              .sort({_id: -1, seq: -1})
              .limit(1)
              .lean()
          )[0]
        : await models.doc.findOneOrNone(target);
    if (source) {
      writes.push({kind: definition.kind, scopeId: childId, value: source.value});
    }
  }
  if (writes.length === 0) {
    return;
  }
  await applyDocWrites({docs, models, seq: atSeq, session, writes});
};
