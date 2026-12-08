import {describe, expect, it, setDefaultTimeout} from "bun:test";
import {rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import path from "node:path";
import {buildDatabaseUri, getMongoServerUri} from "@terreno/test";
import type {Subprocess} from "bun";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import {pollUntil, useReplicaSetConnection} from "../tests/harnessTestHelpers";
import {CHAT_DEMO_SLOW_REPLY} from "./chatDemoModel";

setDefaultTimeout(240_000);

const EXAMPLE_BACKEND_DIR = path.resolve(import.meta.dir, "../..");
const LEASE_SECONDS = 3;
const ORIGIN = "http://localhost:8082";
const FULL_REPLY = CHAT_DEMO_SLOW_REPLY;

interface Backend {
  child: Subprocess;
  logFile: string;
}

interface SseFrame {
  [key: string]: unknown;
}

const freePort = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

const waitForHealth = async ({
  child,
  logFile,
  port,
}: {
  child: Subprocess;
  logFile: string;
  port: number;
}): Promise<void> => {
  await pollUntil(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`Backend exited with ${child.exitCode}; see ${logFile}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        return response.ok ? true : undefined;
      } catch {
        return undefined;
      }
    },
    {intervalMs: 250, timeoutMs: 90_000, what: "backend /health"}
  );
};

const startBackend = async ({
  label,
  mongoUri,
  port,
}: {
  label: string;
  mongoUri: string;
  port: number;
}): Promise<Backend> => {
  const logFile = path.join(
    process.env.TMPDIR ?? tmpdir(),
    `chat-crash-${label}-${DateTime.now().toMillis()}.log`
  );
  const child = Bun.spawn([process.execPath, "run", "src/index.ts"], {
    cwd: EXAMPLE_BACKEND_DIR,
    env: {
      ...process.env,
      AUTH_PROVIDER: "better-auth",
      BETTER_AUTH_SECRET: "terreno-example-crash-better-auth-secret-32",
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      CHAT_DEMO_MODEL: "true",
      CLINIC_DEMO_MODEL: "true",
      HARNESS_LEASE_SECONDS: String(LEASE_SECONDS),
      MONGO_URI: mongoUri,
      PORT: String(port),
      REFRESH_TOKEN_SECRET: "crash-refresh-secret",
      SESSION_SECRET: "crash-session-secret",
      TOKEN_ISSUER: "terreno-crash",
      TOKEN_SECRET: "crash-token-secret",
    },
    stderr: Bun.file(`${logFile}.err`),
    stdout: Bun.file(logFile),
  });
  try {
    await waitForHealth({child, logFile, port});
  } catch (error: unknown) {
    child.kill("SIGKILL");
    throw error;
  }
  return {child, logFile};
};

const stopBackend = async (
  backend: Backend | undefined,
  signal: "SIGKILL" | "SIGTERM"
): Promise<void> => {
  const child = backend?.child;
  if (!child || child.exitCode !== null || child.signalCode) {
    return;
  }
  child.kill(signal);
  const exited = await Promise.race([child.exited, Bun.sleep(15_000).then(() => "timeout")]);
  if (exited === "timeout") {
    child.kill("SIGKILL");
    await child.exited;
  }
};

const signUp = async ({port}: {port: number}): Promise<string> => {
  const email = `crash-${DateTime.now().toMillis()}@terreno.dev`;
  const base = `http://127.0.0.1:${port}`;
  const response = await fetch(`${base}/api/auth/sign-up/email`, {
    body: JSON.stringify({email, name: "Crash User", password: "CrashPassword123!"}),
    headers: {"content-type": "application/json", origin: ORIGIN},
    method: "POST",
  });
  expect(response.ok).toBe(true);
  const body = (await response.json()) as {
    data?: {session?: {token?: string}; token?: string};
    session?: {token?: string};
    token?: string;
  };
  const token =
    body.data?.session?.token ?? body.data?.token ?? body.session?.token ?? body.token ?? "";
  expect(token).not.toBe("");
  await fetch(`${base}/auth/me`, {headers: {authorization: `Bearer ${token}`, origin: ORIGIN}});
  await mongoose.connection
    .collection("user")
    .updateOne({email: email.toLowerCase()}, {$set: {emailVerified: true}});
  return token;
};

/** Read SSE `data:` frames from a response until `stop` returns true or the stream ends. */
const readFrames = async ({
  onFrame,
  response,
}: {
  onFrame: (frame: SseFrame, id: string | undefined) => boolean | undefined;
  response: Response;
}): Promise<void> => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("no response body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const {done, value} = await reader.read();
    if (done) {
      return;
    }
    buffer += decoder.decode(value, {stream: true});
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const lines = block.split("\n");
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
      const id = lines
        .find((line) => line.startsWith("id:"))
        ?.slice(3)
        .trim();
      if (data && onFrame(JSON.parse(data) as SseFrame, id)) {
        await reader.cancel().catch(() => undefined);
        return;
      }
    }
  }
};

describe("durable chat crash and resume", () => {
  useReplicaSetConnection("terreno-example-chat-crash-test");

  it("returns the rest of the reply after the API process is SIGKILLed mid-reply", async () => {
    const replicaSetUri = getMongoServerUri();
    if (!replicaSetUri) {
      throw new Error("replica set not started");
    }
    const mongoUri = buildDatabaseUri({databaseName: mongoose.connection.name, uri: replicaSetUri});
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let first: Backend | undefined;
    let second: Backend | undefined;
    let passed = false;
    let lastEventId: string | undefined;
    try {
      first = await startBackend({label: "first", mongoUri, port});
      const token = await signUp({port});
      const headers = {authorization: `Bearer ${token}`, "content-type": "application/json"};

      // Start a slow reply (the demo model streams its first words, then holds about 4 s), read
      // the stream until a first `{text}` frame proves the reply is in flight, then kill the
      // process while the turn is still running.
      const controller = new AbortController();
      const prompt = await fetch(`${base}/gpt/prompt`, {
        body: JSON.stringify({prompt: "Write something slow"}),
        headers,
        method: "POST",
        signal: controller.signal,
      });
      expect(prompt.status).toBe(200);
      let historyId = "";
      let seenText = "";
      await readFrames({
        onFrame: (frame, id) => {
          if (typeof frame.historyId === "string") {
            historyId = frame.historyId;
          }
          if (typeof frame.text === "string" && frame.replace === undefined) {
            seenText += frame.text;
            lastEventId = id;
            return true;
          }
          expect(frame.done).toBeUndefined();
          return false;
        },
        response: prompt,
      });
      controller.abort();
      expect(historyId).not.toBe("");
      expect(seenText.length).toBeGreaterThan(0);
      expect(FULL_REPLY.startsWith(seenText)).toBe(true);
      expect(seenText).not.toBe(FULL_REPLY);
      expect(lastEventId).toBeDefined();
      // The turn is mid-reply: it has started and has not finished.
      const history = await mongoose.connection
        .collection("gpthistories")
        .findOne({_id: new mongoose.Types.ObjectId(historyId)});
      const conversationId = history?.conversationId;
      expect(conversationId).toBeDefined();
      const events = mongoose.connection.collection("harnessevents");
      expect(await events.countDocuments({streamId: conversationId, type: "turn.started"})).toBe(1);
      expect(await events.countDocuments({streamId: conversationId, type: "turn.finished"})).toBe(
        0
      );

      await stopBackend(first, "SIGKILL");
      expect(first.child.signalCode).toBe("SIGKILL");

      second = await startBackend({label: "second", mongoUri, port});

      // The restarted process recovers the turn after the dead lease expires; the stream
      // endpoint resumes after the last event the client saw and sends the rest and `done`.
      const resumed = await fetch(`${base}/gpt/histories/${historyId}/stream`, {
        headers: {...headers, "last-event-id": String(lastEventId)},
      });
      expect(resumed.status).toBe(200);
      let text = seenText;
      let isDone = false;
      let error: unknown;
      await readFrames({
        onFrame: (frame) => {
          if (frame.replace !== undefined && typeof frame.text === "string") {
            text = frame.text;
          } else if (typeof frame.text === "string") {
            text += frame.text;
          }
          if (frame.error) {
            error = frame.error;
          }
          if (frame.done === true) {
            isDone = true;
            return true;
          }
          return false;
        },
        response: resumed,
      });
      expect(error).toBeUndefined();
      expect(isDone).toBe(true);
      expect(text).toBe(FULL_REPLY);
      expect(await events.countDocuments({streamId: conversationId, type: "turn.finished"})).toBe(
        1
      );

      // Saved once: exactly one assistant prompt, complete.
      const saved = await pollUntil(
        async () => {
          const doc = await mongoose.connection
            .collection("gpthistories")
            .findOne({_id: new mongoose.Types.ObjectId(historyId)});
          const replies = (doc?.prompts ?? []).filter(
            (row: {type: string}) => row.type === "assistant"
          );
          return replies.length > 0 &&
            replies.every((row: {status?: string}) => row.status !== "streaming")
            ? (doc ?? undefined)
            : undefined;
        },
        {timeoutMs: 30_000, what: "the assistant reply to be saved"}
      );
      const replies = saved.prompts.filter((row: {type: string}) => row.type === "assistant");
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toBe(FULL_REPLY);
      passed = true;
    } finally {
      await stopBackend(first, "SIGKILL");
      await stopBackend(second, "SIGTERM");
      for (const backend of passed ? [first, second] : []) {
        if (backend) {
          await rm(backend.logFile, {force: true});
          await rm(`${backend.logFile}.err`, {force: true});
        }
      }
    }
  });
});
