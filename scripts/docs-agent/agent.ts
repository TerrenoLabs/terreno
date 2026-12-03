import {spawn} from "node:child_process";

import {agentEnvironment, agentResultText} from "./lib";

const CURSOR_AGENT_BINARY = "cursor-agent";
const HEARTBEAT_MS = 60_000;
const KILL_GRACE_MS = 10_000;

/**
 * Runs the Cursor Agent CLI headless and returns its final text. The prompt goes over stdin
 * (diffs exceed argv limits). The child sees only `agentEnvironment`, so `GITHUB_TOKEN` and
 * other CircleCI secrets never reach the model or the commands it runs. `canEdit` adds
 * `--force`, which lets the agent write files and run commands; leave it off for a reviewer.
 */
export const runAgent = ({
  canEdit,
  cwd,
  prompt,
  timeoutMs,
}: {
  canEdit: boolean;
  cwd: string;
  prompt: string;
  timeoutMs: number;
}): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const args = ["--trust", "--print", "--output-format", "json"];
    if (canEdit) {
      args.push("--force");
    }
    const model = process.env.CURSOR_MODEL?.trim();
    if (model) {
      args.push("--model", model);
    }
    const child = spawn(CURSOR_AGENT_BINARY, args, {
      cwd,
      // Its own process group, so a timeout can kill the agent and every command it started.
      detached: true,
      env: agentEnvironment(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const startedAt = Date.now();
    // The agent's output is captured, so print a heartbeat: CircleCI kills a step that is
    // silent for its no_output_timeout.
    const heartbeat = setInterval(() => {
      console.info(
        `${CURSOR_AGENT_BINARY}: still running (${Math.round((Date.now() - startedAt) / 60_000)} min)`
      );
    }, HEARTBEAT_MS);
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) {
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group already exited.
      }
    };
    const timer = setTimeout(() => {
      killGroup("SIGTERM");
      // A child that ignores SIGTERM would keep this process, and the CI step, alive.
      setTimeout(() => {
        killGroup("SIGKILL");
        // Release the pipes too, in case a process outside the group still holds them.
        child.stdout.destroy();
        child.stderr.destroy();
      }, KILL_GRACE_MS);
      reject(new Error(`${CURSOR_AGENT_BINARY} timed out after ${timeoutMs / 60_000} min`));
    }, timeoutMs);
    const stop = (): void => {
      clearTimeout(timer);
      clearInterval(heartbeat);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: Error) => {
      stop();
      reject(new Error(`Failed to start ${CURSOR_AGENT_BINARY}: ${error.message}`));
    });
    child.on("close", (code: number | null) => {
      stop();
      if (code !== 0) {
        reject(
          new Error(`${CURSOR_AGENT_BINARY} exited with ${code ?? "a signal"}: ${stderr.trim()}`)
        );
        return;
      }
      resolve(agentResultText(stdout));
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
