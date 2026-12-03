import {spawn} from "node:child_process";

import {agentEnvironment, agentResultText} from "./lib";

const CURSOR_AGENT_BINARY = "cursor-agent";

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
      env: agentEnvironment(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${CURSOR_AGENT_BINARY} timed out after ${timeoutMs / 60_000} min`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(new Error(`Failed to start ${CURSOR_AGENT_BINARY}: ${error.message}`));
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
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
