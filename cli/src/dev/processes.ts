import {spawn as nodeSpawn} from "node:child_process";

import type {CliIo} from "../io";

export interface SpawnOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  onLine: (line: string) => void;
}

export interface SpawnedProcess {
  exited: Promise<number>;
  kill: (signal: string) => void;
}

export interface DevDeps {
  /** Replaces the MongoDB step; tests inject a stub so they never touch a database. */
  ensureMongo?: (options: {
    dataDir: string;
    io: CliIo;
    isCancelled?: () => boolean;
    spawn: (options: SpawnOptions) => SpawnedProcess;
    uri: string;
  }) => Promise<{managed: boolean; stop: () => Promise<void>; uri: string}>;
  fetch: typeof fetch;
  /** Monotonic milliseconds; tests inject a fake clock. Defaults to `performance.now()`. */
  now?: () => number;
  onSignal: (handler: (signal: string) => void) => () => void;
  sleep: (ms: number) => Promise<void>;
  spawn: (options: SpawnOptions) => SpawnedProcess;
}

const lineSplitter = (
  onLine: (line: string) => void
): {end: () => void; push: (chunk: string) => void} => {
  let buffer = "";
  return {
    end: (): void => {
      if (buffer) {
        onLine(buffer);
      }
      buffer = "";
    },
    push: (chunk: string): void => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        onLine(line);
      }
    },
  };
};

const spawnProcess = ({command, cwd, env, onLine}: SpawnOptions): SpawnedProcess => {
  const [file, ...args] = command;
  const child = nodeSpawn(file as string, args, {cwd, env, stdio: ["ignore", "pipe", "pipe"]});
  const splitters = [lineSplitter(onLine), lineSplitter(onLine)];
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => splitters[0]?.push(chunk));
  child.stderr?.on("data", (chunk: string) => splitters[1]?.push(chunk));
  const exited = new Promise<number>((resolve) => {
    child.on("error", (error) => {
      onLine(`failed to start: ${error.message}`);
      resolve(1);
    });
    child.on("close", (code) => {
      for (const splitter of splitters) {
        splitter.end();
      }
      resolve(code ?? 1);
    });
  });
  return {
    exited,
    kill: (signal: string): void => {
      child.kill(signal as NodeJS.Signals);
    },
  };
};

export const processDeps: DevDeps = {
  fetch: globalThis.fetch.bind(globalThis),
  onSignal: (handler) => {
    const onInt = (): void => handler("SIGINT");
    const onTerm = (): void => handler("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    return (): void => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    };
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  spawn: spawnProcess,
};
