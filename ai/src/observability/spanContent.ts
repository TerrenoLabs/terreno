import type mongoose from "mongoose";

import type {ObsSpanModel, ObsTraceModel} from "../types/observability";

/**
 * The one place `@terreno/ai` writes a span or a trace, and the one source of the AI SDK's
 * OpenTelemetry settings (D76). Lint refuses `span.create`, `trace.updateOne`, `ObsSpan.create`,
 * `setAttribute`, `recordException`, an `@opentelemetry/api` import and any
 * `experimental_telemetry` other than `telemetryOf(...)` elsewhere in the package
 * (`ai/biome/span-content.grit`, `ai/biome/telemetry-settings.grit`).
 *
 * Every writer takes a required `redactContent`, true for a sensitive call. A redacted record's
 * `input` and `output` become `SENSITIVE_SPAN_IO` and its `error` and `errorSummary` become
 * `SENSITIVE_SPAN_ERROR`, unless the value was built with `contentFree`: ids, counts, model and
 * tool names, refs, or a fixed error text registered with `contentFreeError`. Only the local trace store passes false for a sensitive trace: it keeps that
 * trace's I/O, flagged, in the app's own database for the observability screens.
 */

/** What a sensitive trace's spans store in place of their input and output. */
export const SENSITIVE_SPAN_IO = {redacted: "sensitive"};

/** What a sensitive trace's spans store in place of an error's text, which can quote content. */
export const SENSITIVE_SPAN_ERROR = "Failed (error text withheld on a sensitive trace)";

const contentFreeValues = new WeakSet<object>();

/**
 * Marks a span `input` or `output` as holding no content (ids, counts, names, an error ref), so a
 * sensitive trace keeps it. Mark only values whose every field is such metadata.
 */
export const contentFree = <T extends object>(value: T): T => {
  contentFreeValues.add(value);
  return value;
};

/** Fixed error texts that quote nothing, registered once each by the module that defines them. */
const contentFreeErrors = new Set<string>();

/**
 * Registers a fixed error text (a constant, never one built from a failure) that a sensitive span
 * may keep as its `error`, such as `[sensitive] The model call failed`.
 */
export const contentFreeError = (text: string): string => {
  contentFreeErrors.add(text);
  return text;
};

const isContentFree = (value: unknown): boolean =>
  typeof value === "object" && value !== null && contentFreeValues.has(value);

/** The fields of a span or trace that can carry a call's content. */
interface ContentFields {
  error?: string;
  errorSummary?: string;
  input?: unknown;
  output?: unknown;
}

/** `record` as a sensitive or ordinary call may store it. */
const withContentPolicy = <T extends ContentFields>(record: T, redactContent: boolean): T => {
  if (!redactContent) {
    return record;
  }
  const stored: T = {...record};
  for (const key of ["input", "output"] as const) {
    if (stored[key] !== undefined && !isContentFree(stored[key])) {
      stored[key] = SENSITIVE_SPAN_IO;
    }
  }
  for (const key of ["error", "errorSummary"] as const) {
    const error = stored[key];
    if (error !== undefined && !contentFreeErrors.has(error)) {
      stored[key] = SENSITIVE_SPAN_ERROR;
    }
  }
  return stored;
};

type SpanRecord = ContentFields & Record<string, unknown>;

interface WriteOptions {
  /** True for a sensitive call: its content is replaced (see above). There is no default. */
  redactContent: boolean;
  session?: mongoose.ClientSession;
}

/** Stores spans. */
export const createSpans = async ({
  model,
  redactContent,
  session,
  spans,
}: WriteOptions & {model: ObsSpanModel; spans: ReadonlyArray<SpanRecord>}): Promise<void> => {
  if (spans.length === 0) {
    return;
  }
  // `ordered`: Mongoose refuses several documents in one transaction without it.
  await model.create(
    spans.map((span) => withContentPolicy(span, redactContent)),
    session ? {ordered: true, session} : {ordered: true}
  );
};

/** Stores a trace and returns it. */
export const createTrace = async ({
  model,
  redactContent,
  session,
  trace,
}: WriteOptions & {model: ObsTraceModel; trace: SpanRecord}): Promise<
  Awaited<ReturnType<ObsTraceModel["create"]>>[number]
> => {
  const [created] = await model.create(
    [withContentPolicy(trace, redactContent)],
    session ? {session} : {}
  );
  return created;
};

/** Sets fields on one span. */
export const updateSpan = async ({
  filter,
  model,
  redactContent,
  session,
  set,
}: WriteOptions & {
  filter: Record<string, unknown>;
  model: ObsSpanModel;
  set: SpanRecord;
}): Promise<void> => {
  await model.updateOne(
    filter,
    {$set: withContentPolicy(set, redactContent)},
    session ? {session} : {}
  );
};

/** Sets fields on one trace, or applies a content-free update such as `$addToSet`. */
export const updateTrace = async ({
  filter,
  model,
  redactContent,
  session,
  set,
}: WriteOptions & {
  filter: Record<string, unknown>;
  model: ObsTraceModel;
  set: SpanRecord;
}): Promise<void> => {
  await model.updateOne(
    filter,
    {$set: withContentPolicy(set, redactContent)},
    session ? {session} : {}
  );
};

/** Records prompt version refs (a name, a version, a label: no content) on a trace, once each. */
export const addTracePromptRefs = async ({
  model,
  refs,
  session,
  traceId,
}: {
  model: ObsTraceModel;
  refs: ReadonlyArray<object>;
  session?: mongoose.ClientSession;
  traceId: mongoose.Types.ObjectId;
}): Promise<void> => {
  await model.updateOne(
    {_id: traceId},
    {$addToSet: {prompts: {$each: refs}}},
    session ? {session} : {}
  );
};

/**
 * The AI SDK telemetry settings for one call. The SDK records a failed call's message and stack
 * on its span even with recording off, so a sensitive call emits no span at all.
 */
export const telemetryOf = (
  functionId: string,
  observability: {sensitive?: boolean}
): {functionId: string; isEnabled: boolean; recordInputs?: false; recordOutputs?: false} => ({
  functionId,
  isEnabled: !observability.sensitive,
  ...(observability.sensitive ? {recordInputs: false, recordOutputs: false} : {}),
});
