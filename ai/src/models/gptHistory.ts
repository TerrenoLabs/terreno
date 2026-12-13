import {
  createdUpdatedPlugin,
  findExactlyOne,
  findOneOrNone,
  isDeletedPlugin,
  syncPlugin,
} from "@terreno/api";
import {ASK_KINDS} from "@terreno/blocks";
import mongoose from "mongoose";

import type {AskOrigin, GptHistoryAskStatus, GptHistoryDocument, GptHistoryModel} from "../types";

const ASK_STATUSES: GptHistoryAskStatus[] = ["pending", "answered", "cancelled"];
const ASK_ORIGINS: AskOrigin[] = ["approval"];

const askOriginField = {
  description:
    "approval when the server asked before running a host tool that needs approval; unset when the model asked",
  enum: ASK_ORIGINS,
  type: String,
};

const promptAskSchema = new mongoose.Schema(
  {
    kind: {
      description: "Ask kind; the model asked with the tool ask_<kind>",
      enum: ASK_KINDS,
      required: true,
      type: String,
    },
    origin: askOriginField,
    status: {
      description:
        "pending while the user can answer; answered or cancelled once the ask is resolved",
      enum: ASK_STATUSES,
      required: true,
      type: String,
    },
  },
  {_id: false, strict: "throw"}
);

const pendingAskSchema = new mongoose.Schema(
  {
    approvalId: {
      description: "AI SDK approval request an approval ask answers; the same as toolCallId",
      type: String,
    },
    created: {description: "When the model asked", required: true, type: Date},
    input: {
      description: "The validated ask input the model sent",
      required: true,
      type: mongoose.Schema.Types.Mixed,
    },
    kind: {
      description: "Ask kind; the model asked with the tool ask_<kind>",
      enum: ASK_KINDS,
      required: true,
      type: String,
    },
    origin: askOriginField,
    promptIndex: {
      description:
        "Number of leading prompts that form the paused turn's history, replayed before responseMessages on resume",
      required: true,
      type: Number,
    },
    responseMessages: {
      description:
        "AI SDK response messages of the paused turn, replayed verbatim with the answer on resume",
      required: true,
      type: mongoose.Schema.Types.Mixed,
    },
    simple: {
      description:
        "Simple card (short text and up to three answer buttons) made when the ask was made",
      required: true,
      type: mongoose.Schema.Types.Mixed,
    },
    toolCallId: {
      description: "Tool call id of the ask; an answer must name it",
      required: true,
      type: String,
    },
    toolName: {description: "Host tool an approval ask asks to run", type: String},
    turnTaskId: {
      description:
        "Durable turn that asked; an answer naming it cannot reach a later ask that reuses the call id",
      type: String,
    },
  },
  // `minimize` would drop empty objects the AI SDK requires on replay, such as a tool call's `input: {}`.
  {_id: false, minimize: false, strict: "throw"}
);

const contentPartSchema = new mongoose.Schema(
  {
    filename: {description: "Original filename of the attached file", type: String},
    gcsKey: {
      description: "Durable storage key for an attachment uploaded through FileStorageService",
      type: String,
    },
    mimeType: {description: "MIME type of the content part", type: String},
    text: {description: "Text content of this part", type: String},
    type: {
      description: "The kind of content this part represents",
      enum: ["text", "image", "file"],
      required: true,
      type: String,
    },
    url: {description: "URL pointing to the content resource", type: String},
  },
  {_id: false, strict: "throw"}
);

const gptHistoryPromptSchema = new mongoose.Schema(
  {
    args: {description: "Arguments passed to a tool call", type: mongoose.Schema.Types.Mixed},
    ask: {
      description: "Set on tool-call rows where the model asked the user a question",
      type: promptAskSchema,
    },
    content: {description: "Multipart content attached to this prompt", type: [contentPartSchema]},
    interruptRequested: {
      description:
        "Set on a streaming reply when the user asked to stop it; the running turn stops and saves it as interrupted",
      type: Boolean,
    },
    model: {description: "AI model identifier used for this prompt", type: String},
    rating: {
      description: "User feedback rating for this prompt",
      enum: ["up", "down"],
      type: String,
    },
    result: {description: "Result returned from a tool call", type: mongoose.Schema.Types.Mixed},
    status: {
      description:
        "Lifecycle of an assistant reply: streaming while partial text is persisted, then complete, error, or interrupted (stopped by the user, keeping its partial text)",
      enum: ["streaming", "complete", "error", "interrupted"],
      type: String,
    },
    streamId: {
      description: "Identifier of the /gpt/prompt reply, used to resume an in-flight stream",
      type: String,
    },
    text: {
      default: "",
      description: "Text content of the prompt or response",
      // Image-only responses carry their payload in content, and streaming replies start empty
      required: function (this: {content?: unknown[]; status?: string}): boolean {
        return !this.content?.length && !this.status;
      },
      type: String,
    },
    toolCallId: {
      description: "Identifier linking a tool result to its originating call",
      type: String,
    },
    toolName: {description: "Name of the tool that was invoked", type: String},
    traceId: {
      description:
        "Observability trace id of this assistant reply; feedback on the reply is recorded against it",
      type: String,
    },
    type: {
      description: "Role of this message in the conversation",
      enum: ["user", "assistant", "system", "tool-call", "tool-result"],
      required: true,
      type: String,
    },
  },
  {_id: false, strict: "throw"}
);

const gptHistorySchema = new mongoose.Schema<GptHistoryDocument, GptHistoryModel>(
  {
    conversationId: {
      description:
        "Harness conversation that runs this chat on the durable engine; unset on a chat the legacy engine runs. `prompts` is a projection of its transcript",
      index: {sparse: true},
      ref: "HarnessConversation",
      type: mongoose.Schema.Types.ObjectId,
    },
    pendingAsk: {
      description:
        "The ask this conversation is waiting on; cleared when the user answers or the ask is cancelled",
      type: pendingAskSchema,
    },
    projectId: {
      description: "Project this conversation belongs to",
      index: true,
      ref: "Project",
      type: mongoose.Schema.Types.ObjectId,
    },
    prompts: {
      default: [],
      description: "Ordered list of messages in this conversation",
      type: [gptHistoryPromptSchema],
    },
    title: {description: "Auto-generated title from the first assistant response", type: String},
    userId: {
      description: "The user who owns this conversation history",
      index: true,
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

gptHistorySchema.plugin(createdUpdatedPlugin);
gptHistorySchema.plugin(isDeletedPlugin);
gptHistorySchema.plugin(findOneOrNone);
gptHistorySchema.plugin(findExactlyOne);
// Stamps a per-stream _syncSeq on every write; required by the /gpt/histories sync config.
gptHistorySchema.plugin(syncPlugin);

/** The `$locals` key a delete's `preDelete` sets to undo its own work when the soft delete fails. */
const FAILED_SOFT_DELETE_UNDO = "failedSoftDeleteUndo";

/**
 * Has a failed save of this history (the soft delete that follows `preDelete`) run `undo` before
 * its error reaches the caller. `undo` must not throw.
 */
export const setFailedSoftDeleteUndo = (
  history: GptHistoryDocument,
  undo: () => Promise<void>
): void => {
  history.$locals[FAILED_SOFT_DELETE_UNDO] = undo;
};

// Runs a delete's undo when its save fails, then passes the save's error on unchanged.
gptHistorySchema.post(
  "save",
  (error: unknown, doc: GptHistoryDocument, next: (error?: Error) => void): void => {
    const undo = doc?.$locals?.[FAILED_SOFT_DELETE_UNDO];
    if (typeof undo !== "function") {
      next(error as Error);
      return;
    }
    delete doc.$locals[FAILED_SOFT_DELETE_UNDO];
    void (undo as () => Promise<void>)().then(
      () => next(error as Error),
      () => next(error as Error)
    );
  }
);

/** The `$locals` key a delete's `preDelete` sets to fence its soft delete on its own token. */
const SOFT_DELETE_FENCE = "softDeleteFence";

/**
 * Has this history's soft delete (the save that follows `preDelete`) run `fence` first: the save
 * goes ahead only when `fence` resolves, and fails with whatever it throws. `fence` checks that
 * the delete still holds the conversation it closed, so a delete a later request already let go
 * of cannot tombstone the chat that request reopened (R23 codex R4).
 */
export const setSoftDeleteFence = (
  history: GptHistoryDocument,
  fence: () => Promise<void>
): void => {
  history.$locals[SOFT_DELETE_FENCE] = fence;
};

// Runs a delete's fence just before its soft delete is written.
gptHistorySchema.pre("save", async function (this: GptHistoryDocument): Promise<void> {
  const fence = this.$locals?.[SOFT_DELETE_FENCE];
  if (typeof fence !== "function" || this.get("deleted") !== true || !this.isModified("deleted")) {
    return;
  }
  delete this.$locals[SOFT_DELETE_FENCE];
  await (fence as () => Promise<void>)();
});

// Virtual ownerId alias so Permissions.IsOwner works with userId field
gptHistorySchema.virtual("ownerId").get(function () {
  return this.userId;
});

// Reused when already registered: a migration file loads this package from `dist` beside `src`.
export const GptHistory = (mongoose.models.GptHistory ??
  mongoose.model<GptHistoryDocument, GptHistoryModel>(
    "GptHistory",
    gptHistorySchema
  )) as GptHistoryModel;

/**
 * A history no conversation owns yet and no delete removed: no `conversationId` (missing or
 * null) and not soft deleted. The link writes (`linkableHistoryFilter`) and the bulk migration's
 * scan, dry run included, read eligibility from this one filter.
 */
export const UNLINKED_LIVE_HISTORY: Readonly<Record<string, unknown>> = Object.freeze({
  $or: [{conversationId: {$exists: false}}, {conversationId: null}],
  deleted: {$ne: true},
});

/**
 * A history a conversation owns: a `conversationId` that is set (missing and `null` are both
 * unlinked, as `UNLINKED_LIVE_HISTORY` and `onLegacyEngine` read it). Every check of whether a
 * chat runs on the durable engine (transcript write protection, the legacy engine's refusal)
 * reads this one filter.
 */
export const LINKED_HISTORY: Readonly<Record<string, unknown>> = Object.freeze({
  conversationId: {$ne: null},
});

/**
 * The filter every write that links a history to a conversation uses: the history, while it is
 * not deleted and has no link. A soft delete is a write on the same document, so a delete and a
 * link are ordered: a link after the delete fails, and a delete after the link sees it (D58).
 */
export const linkableHistoryFilter = (
  historyId: mongoose.Types.ObjectId
): Record<string, unknown> => ({_id: historyId, ...UNLINKED_LIVE_HISTORY});
