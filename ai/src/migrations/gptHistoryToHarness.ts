import mongoose from "mongoose";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {registerHarnessTask} from "../harness/models/harnessTask";
import {toolPartRefsOf, unansweredCalls} from "../harness/toolModelOutput";
import {GptHistory, linkableHistoryFilter, UNLINKED_LIVE_HISTORY} from "../models/gptHistory";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {logFailureRef, logToken} from "../service/safeLog";
import {
  GPT_CHAT_AGENT_NAME,
  HARNESS_AGENT_DEFAULT_MAX_STEPS,
  type HarnessConversationAgent,
  type HarnessConversationDocument,
  type HarnessFilePart,
  type HarnessMessagePart,
  type HarnessMessageRole,
} from "../types/harness";
import type {GptHistoryPrompt} from "../types/index";

type Db = NonNullable<mongoose.Connection["db"]>;

interface MessageDraft {
  aborted: boolean;
  parts: HarnessMessagePart[];
  role: HarnessMessageRole;
  status?: "ok";
  toolCallId?: string;
  toolName?: string;
}

const DEFAULT_BATCH_SIZE = 100;

/**
 * A legacy attachment or generated file as a harness file part. An `image` part saved with no
 * `mimeType` still migrates as an image (`image/*`, which the agent loop sends as an image and
 * lets the provider read the type from the bytes), not as a file with no type.
 */
const filePartOf = (part: NonNullable<GptHistoryPrompt["content"]>[number]): HarnessFilePart => {
  const file = part as {filename?: string; gcsKey?: string; mimeType?: string; url?: string};
  const mediaType = file.mimeType || (part.type === "image" ? "image/*" : undefined);
  return {
    ...(file.filename ? {filename: file.filename} : {}),
    ...(file.gcsKey ? {gcsKey: file.gcsKey} : {}),
    ...(mediaType ? {mediaType} : {}),
    type: "file",
    ...(file.url ? {url: file.url} : {}),
  };
};

/** A user row's parts: its multipart content when it has any, otherwise its text. */
const userPartsOf = (row: GptHistoryPrompt): HarnessMessagePart[] => {
  if (!row.content?.length) {
    return row.text ? [{text: row.text, type: "text"}] : [];
  }
  return row.content.flatMap((part): HarnessMessagePart[] => {
    if (part.type !== "text") {
      return [filePartOf(part)];
    }
    return part.text ? [{text: part.text, type: "text"}] : [];
  });
};

/**
 * An assistant row's parts. The legacy engine stores the reply in `text` and only generated
 * files in `content`, so the text comes first and the non-text content parts follow it.
 */
const assistantPartsOf = (row: GptHistoryPrompt): HarnessMessagePart[] => {
  const textParts: HarnessMessagePart[] = row.text ? [{text: row.text, type: "text"}] : [];
  const contentParts = (row.content ?? []).flatMap((part): HarnessMessagePart[] => {
    if (part.type === "text") {
      return row.text || !part.text ? [] : [{text: part.text, type: "text"}];
    }
    return [filePartOf(part)];
  });
  return [...textParts, ...contentParts];
};

/**
 * The harness messages a history's rows become, in order. Consecutive tool-call rows share
 * one assistant message; each tool result is its own tool message. Rows the harness does not
 * keep as transcript (system prompts, empty rows) are dropped.
 */
const messagesFor = (prompts: ReadonlyArray<GptHistoryPrompt>): MessageDraft[] => {
  const drafts: MessageDraft[] = [];
  let previous: GptHistoryPrompt | undefined;
  for (const row of prompts) {
    const before = previous;
    previous = row;
    if (row.type === "user") {
      const parts = userPartsOf(row);
      if (parts.length > 0) {
        drafts.push({aborted: false, parts, role: "user"});
      }
      continue;
    }
    if (row.type === "assistant") {
      const parts = assistantPartsOf(row);
      if (parts.length > 0) {
        drafts.push({aborted: row.status === "streaming", parts, role: "assistant"});
      }
      continue;
    }
    if (row.type === "tool-call") {
      const part: HarnessMessagePart = {
        input: row.args ?? {},
        toolCallId: row.toolCallId ?? "",
        toolName: row.toolName ?? "",
        type: "tool-call",
      };
      const last = drafts[drafts.length - 1];
      if (before?.type === "tool-call" && last?.role === "assistant") {
        last.parts.push(part);
        continue;
      }
      drafts.push({aborted: false, parts: [part], role: "assistant"});
      continue;
    }
    if (row.type === "tool-result") {
      drafts.push({
        aborted: false,
        parts: [
          {
            isError: false,
            output: row.result,
            toolCallId: row.toolCallId ?? "",
            toolName: row.toolName ?? "",
            type: "tool-result",
          },
        ],
        role: "tool",
        status: "ok",
        toolCallId: row.toolCallId,
        toolName: row.toolName,
      });
    }
  }
  return drafts;
};

/**
 * Whether a legacy transcript holds anything the migration converts into messages (a history of
 * only system rows or blank rows does not). The real run and the dry run both ask this, so the
 * preview counts exactly the histories a run moves.
 */
const hasConvertibleTranscript = (prompts: ReadonlyArray<GptHistoryPrompt>): boolean =>
  messagesFor(prompts).length > 0;

interface LegacyPendingAsk {
  approvalId?: string;
  origin?: string;
  /** Rows before the paused turn's own; the turn's rows (and its calls) start here. */
  promptIndex?: number;
  responseMessages?: ReadonlyArray<{content?: unknown; role?: string}>;
  toolCallId?: string;
}

type MigratedPendingCall = NonNullable<HarnessConversationDocument["pendingToolCall"]>;

/**
 * The host call a legacy approval ask asks to run, read from the paused turn's messages: its
 * `tool-approval-request` names the call, and the call's `tool-call` part holds its input.
 * `occurrence` is which call with that provider id in the paused turn it is (1 for the first): a
 * step of the turn can reuse an earlier step's id, so the id alone does not name the call.
 */
const approvalCallOf = (
  pendingAsk: LegacyPendingAsk
):
  | {call: {input: unknown; toolCallId: string; toolName: string}; occurrence: number}
  | undefined => {
  const approvalId = pendingAsk.approvalId ?? pendingAsk.toolCallId;
  const parts = (pendingAsk.responseMessages ?? []).flatMap((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>)
      : []
  );
  const requestIndex = parts.findIndex(
    (part) => part.type === "tool-approval-request" && part.approvalId === approvalId
  );
  const request = parts[requestIndex];
  const toolCallId = typeof request?.toolCallId === "string" ? request.toolCallId : undefined;
  // The call the request follows: a step of the paused turn can reuse an earlier step's id.
  const sameIdCalls = parts
    .slice(0, Math.max(requestIndex, 0))
    .filter((part) => part.type === "tool-call" && part.toolCallId === toolCallId);
  const call = sameIdCalls.at(-1);
  if (!toolCallId || typeof call?.toolName !== "string") {
    return undefined;
  }
  return {
    call: {input: call.input ?? {}, toolCallId, toolName: call.toolName},
    occurrence: sameIdCalls.length,
  };
};

/**
 * The tool call the migrated conversation waits on, from the history's pending ask: a model ask
 * whose call was copied and has no result yet, or a host-tool approval, which becomes the
 * harness's pending approval of that call (answered by the approval id clients hold, `askId`).
 * Anything else has nothing to resume and is cleared instead. An approval's call is added to the
 * transcript when the history's rows lack it, so its result follows its call.
 */
const pendingToolCallFor = ({
  drafts,
  pendingAsk,
  prompts,
}: {
  drafts: MessageDraft[];
  pendingAsk?: LegacyPendingAsk | null;
  prompts: ReadonlyArray<GptHistoryPrompt>;
}): MigratedPendingCall | undefined => {
  const toolCallId = pendingAsk?.toolCallId;
  if (!pendingAsk || !toolCallId) {
    return undefined;
  }
  const parts = drafts.flatMap((draft) => draft.parts);
  // The paused call is an occurrence in the paused turn's own rows, which start at its
  // `promptIndex`: a call an earlier turn made and finished with the same provider id is another
  // occurrence. Drafts only append to the rows before, so the turn's parts follow theirs.
  const pausedFrom = messagesFor(prompts.slice(0, pendingAsk.promptIndex ?? 0)).flatMap(
    (draft) => draft.parts
  ).length;
  const pausedParts = parts.slice(pausedFrom);
  // A result answers its own call by order (D40), so an earlier call's result with a reused id
  // does not answer the paused one.
  const open = new Set<object>(unansweredCalls(toolPartRefsOf(drafts)));
  const pausedCallOf = (id: string): (typeof parts)[number] | undefined =>
    pausedParts.findLast((part) => part.type === "tool-call" && part.toolCallId === id);
  const isAnswered = (id: string): boolean => {
    const call = pausedCallOf(id);
    return call
      ? !open.has(call)
      : pausedParts.some((part) => part.type === "tool-result" && part.toolCallId === id);
  };
  if (pendingAsk.origin === "approval") {
    const paused = approvalCallOf(pendingAsk);
    if (!paused) {
      return undefined;
    }
    const {call, occurrence} = paused;
    // The approval's call is its occurrence of the id in the paused turn, never another call of
    // that turn or an earlier one that reused the id and finished.
    const stored = pausedParts.filter(
      (part) => part.type === "tool-call" && part.toolCallId === call.toolCallId
    )[occurrence - 1];
    const resultCount = pausedParts.filter(
      (part) => part.type === "tool-result" && part.toolCallId === call.toolCallId
    ).length;
    if (stored ? !open.has(stored) : resultCount >= occurrence) {
      return undefined;
    }
    // The paused host call is often only in the turn's response messages: it is added as its
    // own occurrence, after the turn's earlier occurrences of the id.
    if (!stored) {
      drafts.push({
        aborted: false,
        parts: [{...call, type: "tool-call"}],
        role: "assistant",
      });
    }
    return {askId: toolCallId, ...call, kind: "approval"};
  }
  if (isAnswered(toolCallId)) {
    return undefined;
  }
  const call = pausedCallOf(toolCallId);
  if (call?.type !== "tool-call") {
    return undefined;
  }
  return {input: call.input, kind: "client", toolCallId, toolName: call.toolName};
};

/**
 * Whether some turn of the legacy chat (its rows from one user prompt to the next) produced rows
 * (a tool call, a result, an ask) but no assistant reply row, whose trace alone tells a turn's
 * sensitivity. A turn of only the user's prompt ran no model call.
 */
const hasTurnWithoutReply = (prompts: ReadonlyArray<GptHistoryPrompt>): boolean => {
  let hasOutput = false;
  let hasReply = false;
  for (const row of [...prompts, {text: "", type: "user" as const}]) {
    if (row.type === "user") {
      if (hasOutput && !hasReply) {
        return true;
      }
      hasOutput = false;
      hasReply = false;
    } else if (row.type === "assistant") {
      hasReply = true;
    } else if (row.type !== "system") {
      hasOutput = true;
    }
  }
  return false;
};

/**
 * Whether the legacy chat ever asked, answered an ask or waited on an approval. Each ask answer
 * was its own model request that chose its own sensitivity (`body.sensitive`) with no user row
 * between it and the ask, and it can end in another ask with no reply row, so no row grouping
 * can tell which trace speaks for it.
 */
const hasAskShape = ({
  pendingAsk,
  prompts,
}: {
  pendingAsk: unknown;
  prompts: ReadonlyArray<GptHistoryPrompt>;
}): boolean =>
  Boolean(pendingAsk) ||
  prompts.some(
    (row) =>
      Boolean(row.ask) || (typeof row.toolName === "string" && row.toolName.startsWith("ask_"))
  );

/**
 * Whether the legacy chat may hold sensitive turns (D35, D56): the migration's one sensitivity
 * classifier, which errs to sensitive on any shape it cannot attribute to a trace. A legacy
 * history keeps no flag of its own: a reply's sensitivity is known only from its trace in the
 * local trace store. So a chat counts as sensitive when it has any ask, answer or approval shape
 * (`hasAskShape`), when a turn saved output with no reply row (`hasTurnWithoutReply`), when any
 * reply's local trace is sensitive, and when that cannot be known for every reply (a reply with
 * no trace id, or one whose trace is not in the local store: an external observability backend,
 * observability off, or an expired trace).
 */
const legacySensitivityOf = async ({
  pendingAsk,
  prompts,
  session,
}: {
  pendingAsk: unknown;
  prompts: ReadonlyArray<GptHistoryPrompt>;
  session: mongoose.ClientSession;
}): Promise<boolean> => {
  if (hasAskShape({pendingAsk, prompts})) {
    return true;
  }
  // Every turn that produced output must say through a reply's trace: a turn the legacy engine
  // saved with only tool rows (no text, so no reply row) tells nothing, and neither does another
  // turn's trace.
  if (hasTurnWithoutReply(prompts)) {
    return true;
  }
  const traceIds = prompts.filter((row) => row.type === "assistant").map((row) => row.traceId);
  if (traceIds.length === 0) {
    return false;
  }
  if (traceIds.some((traceId) => !traceId || !mongoose.isValidObjectId(traceId))) {
    return true;
  }
  const unique = [...new Set(traceIds as string[])];
  const traces = await registerObsTrace()
    .find({_id: {$in: unique}})
    .select({sensitive: 1})
    .session(session)
    .lean();
  return traces.length < unique.length || traces.some((trace) => trace.sensitive === true);
};

/** The model of the history's last assistant reply, which the conversation continues with. */
const lastModelOf = (prompts: ReadonlyArray<GptHistoryPrompt>): string | undefined =>
  [...prompts].reverse().find((row) => row.type === "assistant" && row.model)?.model;

export interface MigrateGptHistoryResult {
  conversationId?: mongoose.Types.ObjectId;
  /** False when the history already had a conversation or had no transcript to copy. */
  isMigrated: boolean;
}

/**
 * Copies one legacy `GptHistory` into a harness conversation and points the history at it.
 * Run it inside `session`'s transaction: the conversation, its messages and the history's
 * `conversationId` commit together, so a failure leaves the history on the legacy engine.
 * A history that already has a conversation is returned untouched (idempotent). `prompts`
 * is left as is, so ratings keep their index. `agent` overrides fields of the snapshot, which
 * is the chat agent named `terreno.gpt.chat` and the last model the history used.
 */
export const migrateGptHistory = async ({
  agent,
  historyId,
  session,
}: {
  agent?: Partial<HarnessConversationAgent>;
  historyId: string | mongoose.Types.ObjectId;
  session: mongoose.ClientSession;
}): Promise<MigrateGptHistoryResult> => {
  const history = await GptHistory.findById(historyId).session(session).lean();
  if (!history) {
    return {isMigrated: false};
  }
  if (history.conversationId) {
    return {conversationId: history.conversationId, isMigrated: false};
  }
  if (!hasConvertibleTranscript(history.prompts ?? [])) {
    return {isMigrated: false};
  }
  const drafts = messagesFor(history.prompts ?? []);
  const modelId = lastModelOf(history.prompts);
  // Before the conversation is made: an approval can add its call to `drafts`.
  const pendingToolCall = pendingToolCallFor({
    drafts,
    pendingAsk: history.pendingAsk as LegacyPendingAsk | undefined,
    prompts: history.prompts ?? [],
  });
  const isSensitive = await legacySensitivityOf({
    pendingAsk: history.pendingAsk,
    prompts: history.prompts ?? [],
    session,
  });
  const [conversation] = await registerHarnessConversation().create(
    [
      {
        agent: {
          // The harness reads these on every request; a registry agent's values replace them.
          instructions: "",
          maxSteps: HARNESS_AGENT_DEFAULT_MAX_STEPS,
          name: GPT_CHAT_AGENT_NAME,
          ...agent,
          model: {...agent?.model, ...(modelId ? {modelId} : {})},
        },
        migratedFrom: history._id,
        migratedSeq: drafts.length,
        ...(isSensitive ? {migratedSensitive: true} : {}),
        ownership: {kind: "root"},
        ...(pendingToolCall ? {pendingToolCall} : {}),
        seq: drafts.length,
        userId: history.userId,
      },
    ],
    {session}
  );
  await registerHarnessMessage().insertMany(
    drafts.map((draft, index) => ({...draft, conversationId: conversation._id, seq: index + 1})),
    {session}
  );
  const hasStreamingRow = (history.prompts ?? []).some((row) => row.status === "streaming");
  // A concurrent migration of the same history wins; this one rolls back. The version bump fences
  // every document save loaded before the link (synced models save on `__v`): a transcript edit
  // the legacy check admitted cannot then land on a history the durable engine owns (D53).
  const claimed = await GptHistory.updateOne(
    linkableHistoryFilter(history._id),
    {
      $inc: {__v: 1},
      $set: {
        conversationId: conversation._id,
        // A legacy reply still streaming stops here, as the aborted message it was copied as:
        // its turn's later writes filter on it streaming, so none lands outside the transcript.
        ...(hasStreamingRow
          ? {
              "prompts.$[open].interruptRequested": true,
              "prompts.$[open].status": "interrupted",
            }
          : {}),
      },
      // An ask the conversation cannot resume would otherwise be answered with a 409 forever.
      ...(history.pendingAsk && !pendingToolCall ? {$unset: {pendingAsk: ""}} : {}),
    },
    {...(hasStreamingRow ? {arrayFilters: [{"open.status": "streaming"}]} : {}), session}
  );
  if (claimed.modifiedCount !== 1) {
    throw new Error(`GptHistory ${history._id} was migrated or deleted by another process`);
  }
  return {conversationId: conversation._id, isMigrated: true};
};

export interface MigrateGptHistoriesResult {
  dryRun: boolean;
  failed: number;
  /** Histories migrated, or with `dryRun` the ones that would be. */
  migrated: number;
}

/**
 * Migrates every history that has a transcript and no conversation, `batchSize` at a time,
 * each in its own transaction. A history that fails is logged and counted, and the rest go on.
 * `dryRun` counts and writes nothing. Safe to rerun. `db` must be the database the GptHistory
 * model is connected to; any other one throws before anything is read.
 */
export const migrateGptHistoriesToHarness = async ({
  batchSize = DEFAULT_BATCH_SIZE,
  db,
  dryRun,
}: {
  batchSize?: number;
  db: Db;
  dryRun: boolean;
}): Promise<MigrateGptHistoriesResult> => {
  // Each history migrates through the GptHistory model and the harness models on their own
  // connection, so the scan must read that same database: a scan of any other one would count
  // rows it never migrates, or migrate a same-id row it did not scan.
  const owned = GptHistory.db.db;
  if (!owned || db.client !== owned.client || db.databaseName !== owned.databaseName) {
    throw new Error(
      "migrateGptHistoriesToHarness needs the database the GptHistory model is connected to"
    );
  }
  const histories = db.collection<{_id: mongoose.Types.ObjectId}>(GptHistory.collection.name);
  const result: MigrateGptHistoriesResult = {dryRun, failed: 0, migrated: 0};
  let after: mongoose.Types.ObjectId | undefined;
  for (;;) {
    const batch = await histories
      .find({
        // The same eligibility the link write checks, so a dry run counts what a real run moves.
        ...UNLINKED_LIVE_HISTORY,
        "prompts.0": {$exists: true},
        ...(after ? {_id: {$gt: after}} : {}),
      })
      // A dry run reads each transcript, to count only what the real run would convert.
      .project<{_id: mongoose.Types.ObjectId; prompts?: GptHistoryPrompt[]}>(
        dryRun ? {_id: 1, prompts: 1} : {_id: 1}
      )
      .sort({_id: 1})
      .limit(batchSize)
      .toArray();
    if (batch.length === 0) {
      return result;
    }
    after = batch[batch.length - 1]._id;
    for (const {_id, prompts} of batch) {
      if (dryRun) {
        result.migrated += hasConvertibleTranscript(prompts ?? []) ? 1 : 0;
        continue;
      }
      try {
        let isMigrated = false;
        await mongoose.connection.transaction(async (session) => {
          isMigrated = (await migrateGptHistory({historyId: _id, session})).isMigrated;
        });
        result.migrated += isMigrated ? 1 : 0;
      } catch (error: unknown) {
        result.failed += 1;
        // A database error can quote the transcript it rejected: the log names a ref instead.
        logFailureRef({
          context: {historyId: logToken(String(_id))},
          error,
          message: "GptHistory migration failed",
        });
      }
    }
  }
};

export interface RevertGptHistoryMigrationResult {
  dryRun: boolean;
  /** Conversations the harness has written to since migration; they stay. */
  kept: number;
  reverted: number;
}

/**
 * Undoes `migrateGptHistoriesToHarness` for histories nothing has written to since: deletes
 * the conversation and its messages and unsets the history's `conversationId`. A conversation
 * that has a message past the migrated ones, a task the harness ran for it, a running turn or
 * compaction, or a queued prompt is left and counted in `kept`, because its transcript exists
 * only on the harness.
 */
class RevertFencedSignal extends Error {}

/** The filter for every harness task a conversation owns (its turns and compactions). */
const ownedByConversation = (conversationId: mongoose.Types.ObjectId): Record<string, unknown> => ({
  deleted: {$in: [false, true]},
  "ownership.id": conversationId,
  "ownership.kind": "conversation",
});

/** No turn or compaction runs on the conversation and nothing waits in its queue. */
const isIdleConversation = (conversation: {
  activeTurnTaskId?: unknown;
  compactionTaskId?: unknown;
  queued?: ReadonlyArray<unknown>;
}): boolean =>
  !conversation.activeTurnTaskId &&
  !conversation.compactionTaskId &&
  (conversation.queued?.length ?? 0) === 0;

export const revertGptHistoryMigration = async ({
  dryRun,
}: {
  dryRun: boolean;
}): Promise<RevertGptHistoryMigrationResult> => {
  const Conversation = registerHarnessConversation();
  const Message = registerHarnessMessage();
  const result: RevertGptHistoryMigrationResult = {dryRun, kept: 0, reverted: 0};
  const Task = registerHarnessTask();
  const conversations = await Conversation.find({migratedFrom: {$exists: true}})
    .select({
      activeTurnTaskId: 1,
      compactionTaskId: 1,
      hasForks: 1,
      migratedFrom: 1,
      migratedSeq: 1,
      queued: 1,
      seq: 1,
    })
    .lean();
  for (const conversation of conversations) {
    const hasLaterMessage = await Message.exists({
      conversationId: conversation._id,
      seq: {$gt: conversation.migratedSeq ?? 0},
    });
    // A task the harness ran for the conversation (an approved call's turn commits its task
    // before its first message) means its transcript lives on the harness too.
    const hasTask = await Task.exists(ownedByConversation(conversation._id));
    // A fork reads the migrated messages by reference, so they stay (D58).
    if (
      conversation.hasForks === true ||
      hasLaterMessage ||
      hasTask ||
      !isIdleConversation(conversation) ||
      conversation.seq !== conversation.migratedSeq
    ) {
      result.kept += 1;
      continue;
    }
    if (dryRun) {
      result.reverted += 1;
      continue;
    }
    // The checks above are advisory; the fence below runs in the transaction so a turn that
    // commits in between keeps its conversation.
    let fenced = false;
    try {
      await mongoose.connection.transaction(async (session) => {
        fenced = false;
        const deleted = await Conversation.deleteOne(
          {
            _id: conversation._id,
            activeTurnTaskId: null,
            compactionTaskId: null,
            hasForks: {$ne: true},
            "queued.0": {$exists: false},
            seq: conversation.migratedSeq,
          },
          {session}
        );
        if (deleted.deletedCount === 0) {
          fenced = true;
          return;
        }
        const later = await Message.exists({
          conversationId: conversation._id,
          seq: {$gt: conversation.migratedSeq ?? 0},
        }).session(session);
        const task = await Task.exists(ownedByConversation(conversation._id)).session(session);
        if (later || task) {
          throw new RevertFencedSignal();
        }
        await Message.deleteMany({conversationId: conversation._id}, {session});
        await GptHistory.updateOne(
          {_id: conversation.migratedFrom, conversationId: conversation._id},
          {$unset: {conversationId: ""}},
          {session}
        );
      });
    } catch (error: unknown) {
      if (!(error instanceof RevertFencedSignal)) {
        throw error;
      }
      fenced = true;
    }
    if (fenced) {
      result.kept += 1;
    } else {
      result.reverted += 1;
    }
  }
  return result;
};

/**
 * Where a backend that loaded `@terreno/ai` keeps this module's migration helpers:
 * `globalThis[Symbol.for(GPT_HISTORY_MIGRATION_GLOBAL)]`. A compiled backend (`bun build
 * --compile`) has no `node_modules`, so a migration file it loads from disk cannot import this
 * package; it reads the helpers the running backend registered here instead.
 */
export const GPT_HISTORY_MIGRATION_GLOBAL = "@terreno/ai/migrations/gptHistoryToHarness";

/** The helpers registered under `GPT_HISTORY_MIGRATION_GLOBAL`. */
export interface GptHistoryMigrationHelpers {
  migrateGptHistoriesToHarness: typeof migrateGptHistoriesToHarness;
  revertGptHistoryMigration: typeof revertGptHistoryMigration;
}

(globalThis as Record<symbol, unknown>)[Symbol.for(GPT_HISTORY_MIGRATION_GLOBAL)] = {
  migrateGptHistoriesToHarness,
  revertGptHistoryMigration,
} satisfies GptHistoryMigrationHelpers;
