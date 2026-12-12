import {z} from "zod";

import type {HarnessMessagePart} from "../types/harness";
import {defineTool} from "./defineTool";
import {harnessError} from "./errors";
import {defineExtension} from "./extensions";
import {loadConversationChain} from "./history";
import {registerHarnessConversation} from "./models/harnessConversation";
import {registerHarnessMessage} from "./models/harnessMessage";

const HISTORY_SEARCH_DEFAULT_LIMIT = 20;
const HISTORY_SEARCH_MAX_LIMIT = 50;
const SNIPPET_MAX_CHARS = 500;

export interface HistorySearchMatch {
  role: string;
  seq: number;
  /** At most 500 characters around the hit. */
  text: string;
}

export interface HistorySearchResult {
  matches: HistorySearchMatch[];
  /** True when older hits remain; page with `beforeSeq` set to the last match's `seq`. */
  more: boolean;
}

export interface HistorySearchOptions {
  /** Only messages with a smaller `seq`, to page older hits. */
  beforeSeq?: number;
  /** 1–50, default 20. */
  limit?: number;
}

/** One definition of valid arguments, used by the tool and by `conversation.searchHistory`. */
const searchArguments = z.object({
  beforeSeq: z.number().int().optional().describe("Only search messages before this seq"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(HISTORY_SEARCH_MAX_LIMIT)
    .optional()
    .describe("Maximum matches, 1-50 (default 20)"),
  query: z.string().min(1).describe("Literal text to find"),
});

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Up to 500 characters of `text` centered on the hit at `index`. */
const snippetAround = ({
  index,
  length,
  text,
}: {
  index: number;
  length: number;
  text: string;
}): string => {
  if (text.length <= SNIPPET_MAX_CHARS) {
    return text;
  }
  const spare = Math.max(0, SNIPPET_MAX_CHARS - length);
  const start = Math.max(
    0,
    Math.min(index - Math.floor(spare / 2), text.length - SNIPPET_MAX_CHARS)
  );
  return text.slice(start, start + SNIPPET_MAX_CHARS);
};

/**
 * Search every original message of a conversation (boundary-covered ones included) for
 * `query`, newest first. Read-only.
 */
export const searchConversationHistory = async ({
  conversationId,
  options = {},
  query,
}: {
  conversationId: string;
  options?: HistorySearchOptions;
  query: string;
}): Promise<HistorySearchResult> => {
  const checked = searchArguments.safeParse({...options, query});
  if (!checked.success) {
    throw harnessError({
      // The paths only: an issue's message can quote the value the model sent.
      detail: `searchHistory: invalid ${checked.error.issues
        .map((issue) => issue.path.join(".") || "(root)")
        .join(", ")}`,
      kind: "invalidRequest",
    });
  }
  const limit = checked.data.limit ?? HISTORY_SEARCH_DEFAULT_LIMIT;
  const pattern = new RegExp(escapeRegex(query), "i");
  const chain = await loadConversationChain({
    conversationId,
    conversationModel: registerHarnessConversation(),
  });
  // A fork also searches each ancestor up to the seq it was forked at.
  const filter: Record<string, unknown> = {
    $or: chain.map(({conversationId: id, maxSeq}) => ({
      conversationId: id,
      ...(maxSeq === undefined ? {} : {seq: {$lte: maxSeq}}),
    })),
    parts: {$elemMatch: {text: pattern, type: "text"}},
  };
  if (options.beforeSeq !== undefined) {
    filter.seq = {$lt: options.beforeSeq};
  }
  const rows = await registerHarnessMessage()
    .find(filter)
    .sort({seq: -1})
    .limit(limit + 1)
    .lean();
  const matches: HistorySearchMatch[] = [];
  for (const row of rows.slice(0, limit)) {
    for (const part of row.parts as HarnessMessagePart[]) {
      if (part.type !== "text") {
        continue;
      }
      const hit = pattern.exec(part.text);
      if (!hit) {
        continue;
      }
      matches.push({
        role: row.role,
        seq: row.seq,
        text: snippetAround({index: hit.index, length: hit[0].length, text: part.text}),
      });
      break;
    }
  }
  return {matches, more: rows.length > limit};
};

const searchHistoryTool = defineTool({
  description:
    "Search the full original conversation, including messages already summarized away, for a literal text (case-insensitive). Returns the newest matches first. When `more` is true, pass the last match's `seq` as `beforeSeq` to see older ones.",
  execute: async ({beforeSeq, limit, query}, {conversationId}) =>
    searchConversationHistory({conversationId, options: {beforeSeq, limit}, query}),
  name: "search_history",
  parameters: searchArguments,
  replay: "safe",
});

/** Built-in extension: lets an agent look up messages that compaction or a reset hid. */
export const historySearch = defineExtension({
  name: "historySearch",
  tools: [searchHistoryTool],
});
