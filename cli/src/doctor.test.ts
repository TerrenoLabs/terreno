import {describe, expect, it} from "bun:test";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

import type {CliIo} from "./io";
import {runCli} from "./runCli";

const createIo = (cwd: string): CliIo & {stderrLines: string[]; stdoutLines: string[]} => {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    cwd,
    env: {},
    fetch: Object.assign(async () => new Response(), {preconnect: (): void => {}}),
    stderr: (line: string) => {
      stderrLines.push(line);
    },
    stderrLines,
    stdout: (line: string) => {
      stdoutLines.push(line);
    },
    stdoutLines,
  };
};

describe("terreno doctor", () => {
  it("is a known command listed in help", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const io = createIo(dir);
    await runCli(["--help"], io);
    expect(io.stdoutLines.join("\n")).toContain("doctor");
    await rm(dir, {force: true, recursive: true});
  });

  it("does not reject doctor as an unknown command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const io = createIo(dir);
    await runCli(["doctor", "--json"], io);
    const output = [...io.stdoutLines, ...io.stderrLines].join("\n").toLowerCase();
    expect(output).not.toContain("unknown command");
    await rm(dir, {force: true, recursive: true});
  });

  const REQUIRED = {
    REFRESH_TOKEN_SECRET: "r",
    SESSION_SECRET: "s",
    TOKEN_ISSUER: "i",
    TOKEN_SECRET: "t",
  };

  it("prints each problem with its fix and exits 1 when env vars are missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const io = createIo(dir);
    io.env = {TOKEN_ISSUER: "i"};
    const code = await runCli(["doctor"], io);
    const out = io.stdoutLines.join("\n");
    expect(code).toBe(1);
    expect(out).toContain("env-missing");
    expect(out).toContain("TOKEN_SECRET");
    expect(out).toContain("SESSION_SECRET");
    expect(out).toContain("Fix:");
    expect(out).not.toContain("No problems.");
    await rm(dir, {force: true, recursive: true});
  });

  it("prints No problems. and exits 0 when the env is complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const io = createIo(dir);
    io.env = {...REQUIRED};
    const code = await runCli(["doctor"], io);
    expect(code).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("No problems.");
    await rm(dir, {force: true, recursive: true});
  });

  it("--json prints {ok, problems} and keeps the exit code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const failing = createIo(dir);
    failing.env = {};
    const failCode = await runCli(["doctor", "--json"], failing);
    const failed = JSON.parse(failing.stdoutLines.join("\n"));
    expect(failCode).toBe(1);
    expect(failed.ok).toBe(false);
    expect(failed.problems).toHaveLength(4);
    for (const problem of failed.problems) {
      expect(problem.severity).toBe("error");
      expect(typeof problem.code).toBe("string");
      expect(typeof problem.message).toBe("string");
      expect(typeof problem.fix).toBe("string");
    }

    const passing = createIo(dir);
    passing.env = {...REQUIRED};
    const passCode = await runCli(["doctor", "--json"], passing);
    expect(passCode).toBe(0);
    expect(JSON.parse(passing.stdoutLines.join("\n"))).toEqual({ok: true, problems: []});
    await rm(dir, {force: true, recursive: true});
  });

  it("reads required vars from the project's .env, with export prefixes and quotes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    await writeFile(
      join(dir, ".env"),
      [
        "# comment",
        'export TOKEN_SECRET="t"',
        "TOKEN_ISSUER='i'",
        "REFRESH_TOKEN_SECRET=r",
        "not a var line",
      ].join("\n")
    );
    const io = createIo(dir);
    io.env = {};
    const code = await runCli(["doctor", "--json"], io);
    const report = JSON.parse(io.stdoutLines.join("\n"));
    expect(code).toBe(1);
    expect(report.problems.map((problem: {message: string}) => problem.message)).toEqual([
      "SESSION_SECRET must be set in env.",
    ]);
    await rm(dir, {force: true, recursive: true});
  });

  it("reports an app module that cannot load instead of printing a report", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-doctor-cli-"));
    const io = createIo(dir);
    io.env = {...REQUIRED};
    const code = await runCli(["doctor", "--app", "missing.ts", "--json"], io);
    expect(code).not.toBe(0);
    expect([...io.stdoutLines, ...io.stderrLines].join("\n")).toContain(
      "Could not load the app from missing.ts"
    );
    await rm(dir, {force: true, recursive: true});
  }, 60_000);

  describe("--app", () => {
    // The fixture lives inside the cli package so `@terreno/api` and mongoose resolve from the
    // workspace, as they do in a real project. It is written per run and removed afterwards.
    const CLI_ROOT = resolve(import.meta.dir, "..");

    const FIXTURE = `import mongoose from "mongoose";
import {isDeletedPlugin, modelRouter, Permissions, syncPlugin, TerrenoApp} from "@terreno/api";

const userSchema = new mongoose.Schema(
  {
    admin: {default: false, description: "Admin", type: Boolean},
    email: {description: "Email", type: String},
  },
  {strict: "throw"}
);
const User = mongoose.model("DoctorCliUser", userSchema);

const commentSchema = new mongoose.Schema(
  {
    ownerId: {description: "Owner", type: String},
    title: {description: "Title", type: String},
  },
  {strict: "throw"}
);
commentSchema.plugin(isDeletedPlugin);
commentSchema.plugin(syncPlugin);
const Comment = mongoose.model("DoctorCliComment", commentSchema);

const commentRouter = modelRouter("/comments", Comment, {
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [Permissions.IsAuthenticated],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsAuthenticated],
    update: [Permissions.IsAuthenticated],
  },
  sync: {scope: {type: "owner"}},
});

export const app = new TerrenoApp({
  configureApp: () => {},
  legacyAuth: false,
  realtime: true,
  skipListen: true,
  userModel: User,
}).register(commentRouter);
`;

    const withFixture = async (run: (dir: string) => Promise<void>): Promise<void> => {
      const dir = await mkdtemp(join(CLI_ROOT, ".doctor-fixture-"));
      try {
        await writeFile(join(dir, "app.ts"), FIXTURE);
        await writeFile(
          join(dir, "syncDbSdk.ts"),
          'export const SYNC_COLLECTIONS = ["todos"] as const;\n'
        );
        await run(dir);
      } finally {
        await rm(dir, {force: true, recursive: true});
      }
    };

    interface JsonReport {
      ok: boolean;
      problems: {code: string; fix: string; message: string; severity: string}[];
    }

    const runApp = async (
      dir: string,
      args: string[]
    ): Promise<{code: number; report: JsonReport}> => {
      const io = createIo(dir);
      io.env = {...REQUIRED, MONGO_URI: "mongodb://127.0.0.1:1/terreno-doctor-cli"};
      const code = await runCli(["doctor", "--app", "app.ts", "--json", ...args], io);
      return {code, report: JSON.parse(io.stdoutLines.join("\n")) as JsonReport};
    };

    it("runs runDoctor on the app: an unreachable Mongo is one error and exits 1", async () => {
      await withFixture(async (dir) => {
        const {code, report} = await runApp(dir, []);
        expect(code).toBe(1);
        expect(report.ok).toBe(false);
        const mongo = report.problems.filter((problem) => problem.code === "mongo-unreachable");
        expect(mongo).toHaveLength(1);
        expect(mongo[0].severity).toBe("error");
        expect(mongo[0].fix).toContain("deployment-baseline.md");
      });
    }, 60_000);

    it("--transport fetch reports Express-only pieces as errors; express does not", async () => {
      await withFixture(async (dir) => {
        const express = await runApp(dir, ["--transport", "express"]);
        const expressCodes = express.report.problems.map((problem) => problem.code);
        expect(expressCodes).not.toContain("realtime-node-only");
        expect(expressCodes).not.toContain("express-only-hook");
        expect(expressCodes).not.toContain("rate-limit-store-per-instance");

        const fetchRun = await runApp(dir, ["--transport", "fetch"]);
        expect(fetchRun.code).toBe(1);
        const realtime = fetchRun.report.problems.find(
          (problem) => problem.code === "realtime-node-only"
        );
        expect(realtime?.severity).toBe("error");
        expect(realtime?.fix.length).toBeGreaterThan(0);
        const hook = fetchRun.report.problems.find(
          (problem) => problem.code === "express-only-hook"
        );
        expect(hook?.severity).toBe("error");
        expect(hook?.message).toContain("configureApp");
      });
    }, 60_000);

    it("--sync-sdk warns sync-sdk-stale for a backend collection missing from the file", async () => {
      await withFixture(async (dir) => {
        const without = await runApp(dir, []);
        expect(without.report.problems.map((problem) => problem.code)).not.toContain(
          "sync-sdk-stale"
        );

        const {report} = await runApp(dir, ["--sync-sdk", "syncDbSdk.ts"]);
        const stale = report.problems.find((problem) => problem.code === "sync-sdk-stale");
        expect(stale?.severity).toBe("warning");
        expect(stale?.message).toContain("comments");
        expect(stale?.fix).toContain("bun run sync-sdk");
      });
    }, 60_000);

    it("prints each app problem with a Fix line in the text report", async () => {
      await withFixture(async (dir) => {
        const io = createIo(dir);
        io.env = {...REQUIRED, MONGO_URI: "mongodb://127.0.0.1:1/terreno-doctor-cli"};
        const code = await runCli(["doctor", "--app", "app.ts", "--transport", "fetch"], io);
        const out = io.stdoutLines.join("\n");
        expect(code).toBe(1);
        expect(out).toContain("realtime-node-only");
        expect(out).toContain("mongo-unreachable");
        expect(out).toContain("Fix:");
      });
    }, 60_000);
  });
});
