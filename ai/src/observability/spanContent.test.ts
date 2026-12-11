import {describe, expect, it} from "bun:test";

import type {ObsSpanModel, ObsTraceModel} from "../types/observability";
import {
  contentFree,
  contentFreeError,
  createSpans,
  createTrace,
  telemetryOf,
  updateSpan,
  updateTrace,
} from "./spanContent";

/** A span or trace model that keeps what each write was given. */
const recordingModel = (): {
  creates: unknown[][];
  model: ObsSpanModel & ObsTraceModel;
  updates: unknown[];
} => {
  const creates: unknown[][] = [];
  const updates: unknown[] = [];
  const model = {
    create: async (docs: unknown[]): Promise<unknown[]> => {
      creates.push(docs);
      return docs;
    },
    updateOne: async (_filter: unknown, update: unknown): Promise<void> => {
      updates.push(update);
    },
  };
  return {creates, model: model as unknown as ObsSpanModel & ObsTraceModel, updates};
};

const SPAN = {
  error: "Provider said: Jane Doe has bipolar disorder",
  errorSummary: "Jane Doe",
  input: {prompt: "Jane Doe's chart"},
  name: "terreno.agent.turn",
  output: {text: "Jane Doe is stable"},
};

describe("spanContent", () => {
  it("replaces the input, output and error of a sensitive span with fixed values", async () => {
    const {creates, model} = recordingModel();
    await createSpans({model, redactContent: true, spans: [SPAN]});

    const [stored] = creates[0] as Array<Record<string, unknown>>;
    expect(JSON.stringify(stored)).not.toContain("Jane Doe");
    expect(stored).toEqual({
      error: "Failed (error text withheld on a sensitive trace)",
      errorSummary: "Failed (error text withheld on a sensitive trace)",
      input: {redacted: "sensitive"},
      name: "terreno.agent.turn",
      output: {redacted: "sensitive"},
    });
  });

  it("keeps a sensitive span's content-free values and registered fixed error texts", async () => {
    const {creates, model} = recordingModel();
    const fixedError = contentFreeError("[sensitive] The model call failed");
    const input = contentFree({messageCount: 3, toolCallId: "call_1"});
    await createSpans({
      model,
      redactContent: true,
      spans: [{error: fixedError, input, name: "terreno.agent.tool", output: {text: "Jane Doe"}}],
    });

    expect((creates[0] as unknown[])[0]).toEqual({
      error: fixedError,
      input: {messageCount: 3, toolCallId: "call_1"},
      name: "terreno.agent.tool",
      output: {redacted: "sensitive"},
    });
  });

  it("stores an ordinary call's content as given", async () => {
    const {creates, model} = recordingModel();
    await createTrace({model, redactContent: false, trace: SPAN});
    expect((creates[0] as unknown[])[0]).toEqual(SPAN);
  });

  it("redacts a sensitive span or trace update the same way", async () => {
    const {model, updates} = recordingModel();
    await updateSpan({filter: {}, model, redactContent: true, set: {output: {text: "Jane Doe"}}});
    await updateTrace({filter: {}, model, redactContent: true, set: {error: "Jane Doe"}});

    expect(updates).toEqual([
      {$set: {output: {redacted: "sensitive"}}},
      {$set: {error: "Failed (error text withheld on a sensitive trace)"}},
    ]);
  });

  it("writes nothing for no spans", async () => {
    const {creates, model} = recordingModel();
    await createSpans({model, redactContent: true, spans: []});
    expect(creates).toEqual([]);
  });

  it("turns AI SDK telemetry off for a sensitive call and on otherwise", () => {
    expect(telemetryOf("chat", {sensitive: true})).toEqual({
      functionId: "chat",
      isEnabled: false,
      recordInputs: false,
      recordOutputs: false,
    });
    expect(telemetryOf("chat", {})).toEqual({functionId: "chat", isEnabled: true});
  });
});
