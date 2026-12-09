import {describe, expect, it} from "bun:test";
import {z} from "@terreno/api";
import {jsonSchema, type Tool, tool} from "ai";

import type {HarnessToolApi} from "../types/harness";
import {toHarnessTools} from "./harnessChatTools";

const api = {
  signal: new AbortController().signal,
  taskId: "task-1",
  toolCallId: "call_1",
} as unknown as HarnessToolApi;

const run = async (tools: Record<string, Tool>, name: string, args: unknown): Promise<unknown> => {
  const found = toHarnessTools(tools).find((candidate) => candidate.name === name);
  if (!found) {
    return expect.unreachable(`No tool ${name}`);
  }
  return found.execute?.(args as never, api);
};

describe("toHarnessTools", () => {
  it("keeps a zod schema and defaults to replay never", () => {
    const [converted] = toHarnessTools({
      add: tool({
        description: "Add",
        execute: async ({a}: {a: number}) => a,
        inputSchema: z.object({a: z.number()}),
      }),
    });
    expect(converted.replay).toBe("never");
    expect(converted.parameters.safeParse({a: 1}).success).toBe(true);
    expect(converted.parameters.safeParse({a: "x"}).success).toBe(false);
  });

  it("validates a JSON schema with its own validator and passes the model's call id", async () => {
    const schema = jsonSchema<{n: number}>(
      {properties: {n: {type: "number"}}, required: ["n"], type: "object"},
      {
        validate: (value) =>
          typeof (value as {n?: unknown}).n === "number"
            ? {success: true, value: value as {n: number}}
            : {error: new Error("n must be a number"), success: false},
      }
    );
    const tools = {
      double: tool({
        description: "",
        execute: async ({n}: {n: number}, {toolCallId}) => ({id: toolCallId, n: n * 2}),
        inputSchema: schema,
      }),
    };
    const [converted] = toHarnessTools(tools);
    expect(converted.description).toBe("double");
    expect(converted.parameters.safeParse({n: 2}).success).toBe(true);
    const bad = converted.parameters.safeParse({n: "2"});
    expect(bad.success).toBe(false);
    expect(await run(tools, "double", {n: 2})).toEqual({id: "call_1", n: 4});
  });

  it("accepts any input for a JSON schema without a validator", () => {
    const [converted] = toHarnessTools({
      loose: tool({
        description: "Loose",
        execute: async () => "ok",
        inputSchema: jsonSchema({type: "object"}),
      }),
    });
    expect(converted.parameters.safeParse({anything: true}).success).toBe(true);
  });

  it("awaits an async validator and hands on the value it returns", async () => {
    const [converted] = toHarnessTools({
      parse: tool({
        description: "Parse",
        execute: async ({n}: {n: number}) => n,
        inputSchema: jsonSchema<{n: number}>(
          {type: "object"},
          {
            validate: async (value) =>
              typeof (value as {n?: unknown}).n === "string"
                ? {success: true, value: {n: Number((value as {n: string}).n)}}
                : {error: new Error("n must be a string"), success: false},
          }
        ),
      }),
    });
    expect(await converted.parameters.safeParseAsync({n: "3"})).toEqual({
      data: {n: 3},
      success: true,
    });
    const bad = await converted.parameters.safeParseAsync({n: 3});
    expect(bad.success).toBe(false);
    expect(bad.error?.message).toBe("n must be a string");
    // A caller that cannot wait is refused rather than handed the unchecked input.
    expect(converted.parameters.safeParse({n: "3"}).success).toBe(false);
  });

  it("records the last value of a streamed output", async () => {
    const tools = {
      stream: tool({
        description: "Streams",
        execute: async function* () {
          yield 1;
          yield 2;
        },
        inputSchema: z.object({}),
      }),
    };
    expect(await run(tools, "stream", {})).toBe(2);
  });

  it("skips tools without execute, with approval, or with an invalid name", () => {
    const converted = toHarnessTools({
      "bad name": tool({description: "x", execute: async () => 1, inputSchema: z.object({})}),
      client: tool({description: "x", inputSchema: z.object({})}),
      gated: tool({
        description: "x",
        execute: async () => 1,
        inputSchema: z.object({}),
        needsApproval: true,
      }),
      ok: tool({description: "x", execute: async () => 1, inputSchema: z.object({})}),
    });
    expect(converted.map((candidate) => candidate.name)).toEqual(["ok"]);
  });
});
