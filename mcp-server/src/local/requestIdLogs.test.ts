import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {handleLocalToolCall} from "./localTools.js";
import {lastError, readLogs} from "./tools/readLogs.js";

const line = (fields: Record<string, unknown>): string => `${JSON.stringify(fields)}\n`;

describe("read_logs requestId", () => {
  let projectRoot: string;
  let previousProjectRoot: string | undefined;

  beforeEach((): void => {
    projectRoot = mkdtempSync(join(tmpdir(), "terreno-request-id-"));
    previousProjectRoot = process.env.TERRENO_PROJECT_ROOT;
    process.env.TERRENO_PROJECT_ROOT = projectRoot;
    const logDir = join(projectRoot, "example-backend", ".terreno", "logs");
    mkdirSync(logDir, {recursive: true});
    writeFileSync(
      join(logDir, "app.log"),
      line({
        level: "info",
        message: "a-backend-late",
        requestId: "a",
        timestamp: "2026-12-01T10:00:03.000Z",
      }) +
        line({
          level: "info",
          message: "b-backend",
          requestId: "b",
          timestamp: "2026-12-01T10:00:02.000Z",
        }) +
        line({
          level: "info",
          message: "a-backend-early",
          requestId: "a",
          timestamp: "2026-12-01T10:00:01.000Z",
        }) +
        line({level: "info", message: "no-id", timestamp: "2026-12-01T10:00:00.500Z"})
    );
    writeFileSync(
      join(logDir, "browser.log"),
      line({
        level: "error",
        message: "a-browser",
        requestId: "a",
        timestamp: "2026-12-01T10:00:02.500Z",
      }) +
        line({
          level: "error",
          message: "b-browser",
          requestId: "b",
          timestamp: "2026-12-01T10:00:04.000Z",
        })
    );
  });

  afterEach((): void => {
    rmSync(projectRoot, {force: true, recursive: true});
    if (previousProjectRoot === undefined) {
      Reflect.deleteProperty(process.env, "TERRENO_PROJECT_ROOT");
    } else {
      process.env.TERRENO_PROJECT_ROOT = previousProjectRoot;
    }
  });

  it("returns only the browser and backend lines for the id, in time order", async (): Promise<void> => {
    const result = JSON.parse(
      await readLogs({requestId: "a", sources: ["backend", "browser"]})
    ) as {entries: Array<{message?: string; source: string}>};
    expect(result.entries.map((entry) => entry.message)).toEqual([
      "a-backend-early",
      "a-browser",
      "a-backend-late",
    ]);
    expect(result.entries.map((entry) => entry.source)).toEqual(["backend", "browser", "backend"]);
  });

  it("returns no entries for an unknown id", async (): Promise<void> => {
    const result = JSON.parse(
      await readLogs({requestId: "missing", sources: ["backend", "browser"]})
    ) as {entries: unknown[]};
    expect(result.entries).toEqual([]);
  });

  it("accepts requestId through the read_logs tool call", async (): Promise<void> => {
    const response = await handleLocalToolCall("read_logs", {
      requestId: "b",
      sources: ["backend", "browser"],
    });
    const text = response.content[0]?.type === "text" ? response.content[0].text : "";
    const result = JSON.parse(text) as {entries: Array<{message?: string}>};
    expect(result.entries.map((entry) => entry.message)).toEqual(["b-backend", "b-browser"]);
  });

  it("last_error output includes the code and hint of the failing browser line", async (): Promise<void> => {
    const logDir = join(projectRoot, "example-backend", ".terreno", "logs");
    writeFileSync(
      join(logDir, "browser.log"),
      line({
        code: "todo-not-found",
        hint: "Check the todo id.",
        level: "error",
        message: "GET /todos/1 failed with 404",
        requestId: "c",
        timestamp: "2026-12-01T10:00:09.000Z",
      })
    );
    const output = await lastError({sources: ["browser"]});
    expect(output).toContain("todo-not-found");
    expect(output).toContain("Check the todo id.");
  });
});
