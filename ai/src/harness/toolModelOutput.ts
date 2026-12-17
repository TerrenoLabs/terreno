import type {ToolResultPart} from "ai";
import {redactCredentialInData} from "../service/keyedModel";
import {aiLog, clientIdToken, logToken} from "../service/safeLog";
import type {AnyHarnessToolDefinition, HarnessToolResultPart} from "../types/harness";

type ModelOutput = ToolResultPart["output"];

/** What the model sees of a result whose tool's `toModelOutput` threw or rejected. */
const MODEL_OUTPUT_UNAVAILABLE: ModelOutput = {
  type: "error-text",
  value: "The tool's result could not be prepared for the model",
};

interface ToolCallRef {
  input: unknown;
  toolCallId: string;
}

/** Logs a serializer failure by tool and call only: its message can quote the result. */
const logSerializerFailure = (tool: AnyHarnessToolDefinition, call: ToolCallRef): void => {
  aiLog.warn("A tool's toModelOutput failed, so the model gets a fixed text", {
    toolCallId: clientIdToken(call.toolCallId),
    toolName: logToken(tool.name),
  });
};

/**
 * Runs a tool's `toModelOutput` once, when its result is recorded, awaiting an async one. A
 * serializer that throws or rejects yields `MODEL_OUTPUT_UNAVAILABLE`, so neither the raw result
 * nor the error reaches the model. Undefined when the tool has no serializer.
 */
export const recordToolModelOutput = async ({
  call,
  output,
  tool,
}: {
  call: ToolCallRef;
  output: unknown;
  tool: AnyHarnessToolDefinition;
}): Promise<ModelOutput | undefined> => {
  if (!tool.toModelOutput) {
    return undefined;
  }
  try {
    return (await tool.toModelOutput(output, call)) ?? undefined;
  } catch {
    logSerializerFailure(tool, call);
    return MODEL_OUTPUT_UNAVAILABLE;
  }
};

/** A successful result's stored model output: what replay and compaction send for it. */
export const storedModelOutputOf = (part: HarnessToolResultPart): ModelOutput | undefined =>
  part.isError ? undefined : part.modelOutput;

/** Model outputs `replayToolModelOutputs` computed, by the stored result part they describe. */
export type ReplayedToolOutputs = ReadonlyMap<object, ModelOutput>;

/**
 * Runs, once per request or compaction, each tool's `toModelOutput` for the successful results
 * recorded before results kept their `modelOutput`, awaiting an async one as `recordToolModelOutput`
 * does: a serializer that throws or rejects yields the fixed text. Each gets the input of the call
 * its result answers (`inputsOfToolResults`). Results whose tool is unknown or has no serializer
 * are left out. Both the request builder and compaction read old results through this, so neither
 * drops a successful async conversion.
 *
 * Each output has `apiKey` (the key of the turn or compaction the request runs under) redacted, as
 * `recordToolModelOutput`'s output is when a call commits: a serializer can quote the key, and an
 * older result's output is serialized again on every request (D86).
 */
export const replayToolModelOutputs = async ({
  apiKey,
  history,
  tools,
}: {
  apiKey: string | undefined;
  history: ReadonlyArray<StoredToolMessage>;
  tools: ReadonlyMap<string, AnyHarnessToolDefinition> | undefined;
}): Promise<ReplayedToolOutputs> => {
  const replayed = new Map<object, ModelOutput>();
  const inputOfResult = inputsOfToolResults(history);
  for (const message of history) {
    for (const part of message.parts) {
      if (part.type !== "tool-result") {
        continue;
      }
      const result = part as unknown as HarnessToolResultPart;
      const tool = tools?.get(result.toolName);
      if (result.isError || storedModelOutputOf(result) || !tool?.toModelOutput) {
        continue;
      }
      const output = await recordToolModelOutput({
        call: {input: inputOfResult.get(part), toolCallId: result.toolCallId},
        output: result.output,
        tool,
      });
      if (output) {
        replayed.set(part, redactCredentialInData(output, apiKey));
      }
    }
  }
  return replayed;
};

/**
 * What the model sees of a stored, successful tool result through its tool: the `modelOutput`
 * recorded with it, else (a result recorded before results kept one) the output
 * `replayToolModelOutputs` computed for it. Undefined when neither applies: the tool has no
 * serializer, or is unknown.
 */
export const toolModelOutputOf = ({
  part,
  replayed,
}: {
  part: HarnessToolResultPart;
  replayed: ReplayedToolOutputs;
}): ModelOutput | undefined => storedModelOutputOf(part) ?? replayed.get(part);

/** A model output as compaction's summarizer reads it: text, with media named, not inlined. */
export const modelOutputText = (output: ModelOutput): string => {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "json":
    case "error-json":
      return JSON.stringify(output.value);
    case "content":
      return output.value
        .map((item) => (item.type === "text" ? item.text : `[${item.type}]`))
        .join("\n");
    default:
      return JSON.stringify(output);
  }
};

/** One tool call or tool result, in transcript order, for `pairToolParts`. */
export interface ToolPartRef<Ref> {
  kind: "call" | "result";
  ref: Ref;
  toolCallId: string;
  /** The turn that wrote the part, when known. */
  turnTaskId?: string;
}

/**
 * Pairs each tool result with the call it answers: the nearest earlier call with its id that no
 * other result answered, from the result's own turn when one is. A provider can repeat a call id
 * across turns, so a result is never paired by its id alone. Returns result ref to call ref.
 */
export const pairToolParts = <Ref>(parts: ReadonlyArray<ToolPartRef<Ref>>): Map<Ref, Ref> => {
  const open = new Map<string, Array<ToolPartRef<Ref>>>();
  const pairs = new Map<Ref, Ref>();
  for (const part of parts) {
    const calls = open.get(part.toolCallId) ?? [];
    if (part.kind === "call") {
      calls.push(part);
      open.set(part.toolCallId, calls);
      continue;
    }
    const sameTurn = calls.findLastIndex((call) => call.turnTaskId === part.turnTaskId);
    const index = sameTurn >= 0 ? sameTurn : calls.length - 1;
    if (index < 0) {
      continue;
    }
    const [call] = calls.splice(index, 1);
    pairs.set(part.ref, (call as ToolPartRef<Ref>).ref);
  }
  return pairs;
};

/**
 * The calls among `parts` that no result answers, in transcript order, paired as `pairToolParts`
 * pairs them. A call whose id an earlier call reused is still open when only that earlier call
 * has its result.
 */
export const unansweredCalls = <Ref>(parts: ReadonlyArray<ToolPartRef<Ref>>): Ref[] => {
  const answered = new Set(pairToolParts(parts).values());
  return parts
    .filter((part) => part.kind === "call" && !answered.has(part.ref))
    .map(({ref}) => ref);
};

/**
 * The tool rows of a chat history (`GptHistory.prompts`), in order, as `pairToolParts` reads
 * them; each is named by its index. A row's `streamId` names its turn when it has one.
 */
export const historyToolRefsOf = (
  rows: ReadonlyArray<{streamId?: string | null; toolCallId?: string | null; type: string}>
): Array<ToolPartRef<number>> =>
  rows.flatMap(
    (row, index): Array<ToolPartRef<number>> =>
      (row.type === "tool-call" || row.type === "tool-result") && row.toolCallId
        ? [
            {
              kind: row.type === "tool-call" ? "call" : "result",
              ref: index,
              toolCallId: row.toolCallId,
              ...(row.streamId ? {turnTaskId: row.streamId} : {}),
            },
          ]
        : []
  );

/** The tool parts of stored messages, in order, as `pairToolParts` reads them. */
export const toolPartRefsOf = <Part extends {type: string; toolCallId?: string}>(
  messages: ReadonlyArray<{
    parts: ReadonlyArray<Part>;
    turnTaskId?: {toString: () => string} | null;
  }>
): Array<ToolPartRef<Part>> =>
  messages.flatMap((message) => {
    const turnTaskId = message.turnTaskId ? String(message.turnTaskId) : undefined;
    return message.parts.flatMap(
      (part): Array<ToolPartRef<Part>> =>
        (part.type === "tool-call" || part.type === "tool-result") && part.toolCallId
          ? [
              {
                kind: part.type === "tool-call" ? "call" : "result",
                ref: part,
                toolCallId: part.toolCallId,
                ...(turnTaskId ? {turnTaskId} : {}),
              },
            ]
          : []
    );
  });

/** A stored message's tool parts, as `pairToolParts` reads them. */
interface StoredToolMessage {
  parts: ReadonlyArray<{type: string; toolCallId?: string; input?: unknown}>;
  turnTaskId?: {toString: () => string} | null;
}

/**
 * The input of the call each stored tool result answers, by result part, paired in transcript
 * order and by turn (`pairToolParts`). A tool's `toModelOutput` replayed for an old result gets
 * that call's own input, never a later call's that reused its id.
 */
const inputsOfToolResults = (history: ReadonlyArray<StoredToolMessage>): Map<object, unknown> => {
  const inputs = new Map<object, unknown>();
  for (const [result, call] of pairToolParts<object>(toolPartRefsOf(history))) {
    inputs.set(result, (call as {input?: unknown}).input);
  }
  return inputs;
};
