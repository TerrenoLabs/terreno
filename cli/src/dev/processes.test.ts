import {describe, expect, it} from "bun:test";

import {processDeps} from "./processes";

describe("processDeps", () => {
  it("spawns a child, splits its stdout and stderr into lines, and reports the exit code", async () => {
    const lines: string[] = [];
    const proc = processDeps.spawn({
      command: [
        process.execPath,
        "-e",
        "process.stdout.write('one\\ntwo\\npartial'); process.stderr.write('oops\\n'); process.exit(3)",
      ],
      cwd: process.cwd(),
      env: {PATH: process.env.PATH ?? ""},
      onLine: (line) => lines.push(line),
    });
    expect(await proc.exited).toBe(3);
    expect(lines).toContain("one");
    expect(lines).toContain("two");
    expect(lines).toContain("partial");
    expect(lines).toContain("oops");
  });

  it("reports a command that cannot start as exit 1 with a message", async () => {
    const lines: string[] = [];
    const proc = processDeps.spawn({
      command: ["/nonexistent/terreno-binary"],
      cwd: process.cwd(),
      env: {},
      onLine: (line) => lines.push(line),
    });
    expect(await proc.exited).toBe(1);
    expect(lines.join("\n")).toContain("failed to start");
  });

  it("kill signals the child", async () => {
    const proc = processDeps.spawn({
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      env: {PATH: process.env.PATH ?? ""},
      onLine: () => {},
    });
    proc.kill("SIGTERM");
    expect(await proc.exited).not.toBe(0);
  });

  it("onSignal calls the handler for SIGINT and stops after unsubscribe", () => {
    const received: string[] = [];
    const off = processDeps.onSignal((signal) => received.push(signal));
    process.emit("SIGINT");
    off();
    process.emit("SIGINT");
    expect(received).toEqual(["SIGINT"]);
  });

  it("sleep resolves", async () => {
    await processDeps.sleep(1);
  });
});
