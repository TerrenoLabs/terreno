import {createdUpdatedPlugin, findExactlyOne, findOneOrNone, isDeletedPlugin} from "@terreno/api";
import mongoose from "mongoose";

import {
  HARNESS_CONVERSATION_STATUSES,
  HARNESS_WHEN_BUSY,
  type HarnessConversationDocument,
  type HarnessConversationModel,
} from "../../types/harness";

const modelRefSchema = {
  modelId: {description: "Provider model id, for example claude-sonnet-5-5", type: String},
  provider: {description: "Provider name the models resolver understands", type: String},
};

const harnessConversationSchema = new mongoose.Schema<
  HarnessConversationDocument,
  HarnessConversationModel
>(
  {
    activeTurnTaskId: {
      description: "Turn task running on this conversation while it is busy",
      ref: "HarnessTask",
      type: mongoose.Schema.Types.ObjectId,
    },
    agent: {
      extensions: {
        default: [],
        description: "Extension names applied to this conversation's requests",
        type: [String],
      },
      fallbackModels: {
        default: [],
        description: "Models tried in order after the primary model's retries run out",
        type: [new mongoose.Schema(modelRefSchema, {_id: false, strict: "throw"})],
      },
      instructions: {description: "System prompt sent with every model request", type: String},
      maxSteps: {description: "Model requests one turn may make", type: Number},
      model: modelRefSchema,
      name: {description: "Registered agent definition name", required: true, type: String},
      outputSchema: {
        description:
          "Serialized JSON Schema the final answer must match (subagent structured output)",
        type: String,
      },
      toolChoice: {
        description:
          "How the model may call tools on a request that offers them; unset is the provider's default (auto)",
        enum: ["auto", "none", "required"],
        type: String,
      },
      tools: {
        default: [],
        description: "Tool names the model may call in this conversation",
        type: [String],
      },
    },
    closed: {
      description:
        "Set when the conversation's deletion starts; no turn starts or queues on it after that",
      type: Boolean,
    },
    compactionTaskId: {
      description:
        "Compaction task holding the conversation's single compaction slot; free once that task has ended",
      ref: "HarnessTask",
      type: mongoose.Schema.Types.ObjectId,
    },
    deleteSweepFailures: {
      description:
        "How many sweeps in a row failed to finish this conversation's abandoned delete; sets the backoff in deleteSweepRetryAt",
      type: Number,
    },
    deleteSweepRetryAt: {
      description:
        "Before this time (the database's clock), the abandoned-delete sweep leaves this conversation, after it failed to finish its delete; the delete tokens keep their own times",
      type: Date,
    },
    deletesInFlight: {
      default: undefined,
      description:
        "The history deletes that closed this conversation and have not finished; a delete whose soft delete fails removes its own and reopens the conversation when none is left",
      type: [
        new mongoose.Schema(
          {
            at: {
              description: "When the delete closed the conversation, by the database's clock",
              required: true,
              type: Date,
            },
            id: {description: "The delete's own id", required: true, type: String},
          },
          {_id: false, strict: "throw"}
        ),
      ],
    },
    hasForks: {
      description:
        "Set when a fork is made from this conversation: a fork reads its messages by reference, so they are never removed (a migration rollback keeps the conversation)",
      type: Boolean,
    },
    historyId: {
      description:
        "GptHistory that projects this conversation; tools resolve the chat from it on any instance",
      ref: "GptHistory",
      type: mongoose.Schema.Types.ObjectId,
    },
    migratedFrom: {
      description:
        "GptHistory this conversation was migrated from; set only on a chat that started on the legacy engine",
      index: {sparse: true},
      ref: "GptHistory",
      type: mongoose.Schema.Types.ObjectId,
    },
    migratedSensitive: {
      description:
        "Set by the GptHistory migration when a copied legacy reply ran under a sensitive trace; every model call on the chat and its forks keeps no provider text",
      type: Boolean,
    },
    migratedSeq: {
      description:
        "Highest message seq the GptHistory migration wrote; a message past it means the harness has run on the conversation",
      type: Number,
    },
    ownerKey: {
      description:
        "Deterministic key of the rt.runAgent call (phase visit, attempt, call index) that created this subagent conversation",
      type: String,
    },
    ownership: {
      id: {
        description: "Owning task id for a subagent conversation; empty for root conversations",
        ref: "HarnessTask",
        type: mongoose.Schema.Types.ObjectId,
      },
      kind: {
        default: "root",
        description: "What owns this conversation: nothing (root) or a task (subagent)",
        enum: ["root", "task"],
        type: String,
      },
    },
    parent: {
      conversationId: {
        description:
          "Conversation this one was forked from; its messages up to `seq` are read by reference",
        ref: "HarnessConversation",
        type: mongoose.Schema.Types.ObjectId,
      },
      seq: {
        description: "Last parent message seq the fork includes",
        type: Number,
      },
    },
    pendingToolCall: {
      askId: {
        description:
          "Id clients answer the pending call by, when it differs from toolCallId (an approval migrated from a legacy chat)",
        type: String,
      },
      input: {
        description: "Arguments the model sent to the pending tool call",
        type: mongoose.Schema.Types.Mixed,
      },
      kind: {
        description:
          "client: the tool has no execute; approval: the tool runs once the client approves",
        enum: ["approval", "client"],
        type: String,
      },
      surface: {
        description:
          "Chat surface of the turn that made the pending call, so its ask is rebuilt for that screen",
        type: String,
      },
      toolCallId: {description: "Model-assigned id of the pending tool call", type: String},
      toolName: {description: "Tool the pending call names", type: String},
      turnTaskId: {
        description: "Turn that made the pending call",
        ref: "HarnessTask",
        type: mongoose.Schema.Types.ObjectId,
      },
    },
    queued: {
      default: [],
      description:
        "Submissions waiting on the active turn, oldest first: queued for a later turn, or steering the active one",
      type: [
        new mongoose.Schema(
          {
            attachments: {
              description: "Images and files that join the queued user message",
              type: [mongoose.Schema.Types.Mixed],
            },
            content: {
              description: "Submitted user content",
              type: mongoose.Schema.Types.Mixed,
            },
            prompts: {
              description: "Prompt versions the queued turn uses, applied when it starts",
              type: [mongoose.Schema.Types.Mixed],
            },
            requestId: {description: "Caller idempotency key of the submission", type: String},
            settings: {
              description:
                "Per-turn instructions and chat surface, written to the conversation when the queued turn starts",
              type: mongoose.Schema.Types.Mixed,
            },
            stopTurnTaskId: {
              description:
                "Send now: the turn running when the entry was queued, which is stopped so the entry runs next",
              type: String,
            },
            submittedAt: {description: "When the submission arrived", type: Date},
            trace: {
              description: "Trace fields of the queued turn, applied when it starts",
              type: mongoose.Schema.Types.Mixed,
            },
            whenBusy: {
              description:
                "queue: run as its own turn later; steer: join the active turn's next model request",
              enum: Object.values(HARNESS_WHEN_BUSY),
              type: String,
            },
          },
          {_id: false, strict: "throw"}
        ),
      ],
    },
    requiresApiKey: {
      description:
        "True when the chat was started with a per-request API key. The key is held in one process only, so a model resolver on another instance fails the turn instead of using server credentials",
      type: Boolean,
    },
    seq: {
      default: 0,
      description: "Highest message sequence number handed out; messages count up from 1",
      type: Number,
    },
    status: {
      default: HARNESS_CONVERSATION_STATUSES.idle,
      description: "idle, or busy while a turn task runs",
      enum: Object.values(HARNESS_CONVERSATION_STATUSES),
      type: String,
    },
    surface: {
      description:
        "Chat surface of the latest turn (full or compact); the chat's ask tools are built for it on any instance",
      enum: ["compact", "full"],
      type: String,
    },
    uiBlocks: {
      description:
        "Whether the /gpt chat's replies are block documents (its route had uiBlocks on when the chat started). Their text reaches the history only after the chat finalizer validates and sanitizes it. Unset on a conversation from before the field: only a reply that looks like a block document is held",
      type: Boolean,
    },
    userId: {
      description: "User the conversation belongs to; turn tasks run as this user",
      ref: "User",
      type: mongoose.Schema.Types.ObjectId,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

harnessConversationSchema.plugin(createdUpdatedPlugin);
harnessConversationSchema.plugin(isDeletedPlugin);
harnessConversationSchema.plugin(findOneOrNone);
harnessConversationSchema.plugin(findExactlyOne);
harnessConversationSchema.index({created: -1, userId: 1});
harnessConversationSchema.index({"ownership.id": 1, "ownership.kind": 1});
// The sweep finds busy conversations whose active turn already ended.
// biome-ignore assist/source/useSortedKeys: status leads; the sweep matches busy first
harnessConversationSchema.index({status: 1, activeTurnTaskId: 1});
// The queue sweep finds idle conversations that still have queued submissions.
harnessConversationSchema.index(
  {"queued.requestId": 1, status: 1},
  {partialFilterExpression: {"queued.requestId": {$exists: true}}}
);
// The abandoned-delete sweep finds conversations a delete closed and never finished.
harnessConversationSchema.index(
  {"deletesInFlight.at": 1},
  {partialFilterExpression: {"deletesInFlight.at": {$exists: true}}}
);
// One subagent conversation per rt.runAgent call, however often the phase re-runs.
harnessConversationSchema.index(
  {ownerKey: 1, "ownership.id": 1},
  {partialFilterExpression: {ownerKey: {$type: "string"}}, unique: true}
);

export const registerHarnessConversation = (): HarnessConversationModel => {
  if (mongoose.models.HarnessConversation) {
    return mongoose.models.HarnessConversation as HarnessConversationModel;
  }
  return mongoose.model<HarnessConversationDocument, HarnessConversationModel>(
    "HarnessConversation",
    harnessConversationSchema
  );
};
