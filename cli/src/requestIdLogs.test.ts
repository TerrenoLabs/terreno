import {describe, expect, it} from "bun:test";

import type {CliIo, ToolCallResult} from "./io";
import {runCli} from "./runCli";

interface Harness {
  calls: Array<{args: Record<string, unknown>; name: string}>;
  io: CliIo;
  stderr: string[];
  stdout: string[];
}

const createHarness = (entries: Array<Record<string, unknown>>): Harness => {
  const calls: Harness["calls"] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    cwd: process.cwd(),
    env: {},
    fetch: globalThis.fetch,
    localTools: {
      call: async (name, args): Promise<ToolCallResult> => {
        calls.push({args, name});
        return {content: [{text: JSON.stringify({entries}), type: "text"}]};
      },
      tools: [
        {
          description: "Read logs.",
          inputSchema: {properties: {}, type: "object"},
          name: "read_logs",
        },
      ],
    },
    stderr: (value: string): void => {
      stderr.push(value);
    },
    stdout: (value: string): void => {
      stdout.push(value);
    },
  };
  return {calls, io, stderr, stdout};
};

describe("terreno logs --request", () => {
  it("asks read_logs for the id and prints the lines in time order", async (): Promise<void> => {
    const {calls, io, stderr, stdout} = createHarness([
      {
        message: "a-early",
        requestId: "a",
        source: "backend",
        timestamp: "2026-12-01T10:00:01.000Z",
      },
      {
        message: "a-browser",
        requestId: "a",
        source: "browser",
        timestamp: "2026-12-01T10:00:02.000Z",
      },
      {message: "a-late", requestId: "a", source: "backend", timestamp: "2026-12-01T10:00:03.000Z"},
    ]);
    expect(await runCli(["logs", "--request", "a"], io)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("read_logs");
    expect(calls[0]?.args.requestId).toBe("a");
    const printed = stdout.join("\n");
    expect(printed.indexOf("a-early")).toBeGreaterThanOrEqual(0);
    expect(printed.indexOf("a-early")).toBeLessThan(printed.indexOf("a-browser"));
    expect(printed.indexOf("a-browser")).toBeLessThan(printed.indexOf("a-late"));
    expect(stderr).toEqual([]);
  });

  it("exits 0 and says no lines for an unknown id", async (): Promise<void> => {
    const {io, stdout} = createHarness([]);
    expect(await runCli(["logs", "--request", "zzz"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("no lines for request zzz");
  });
});
