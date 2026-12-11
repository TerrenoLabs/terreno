import {isAPIError, logger} from "@terreno/api";
import type {Duration} from "luxon";

import {logFailureRef} from "../service/safeLog";
import {HarnessCommitConflictError} from "./commit";
import {HARNESS_ERRORS} from "./errors";

/** How a bounded abort ended: it committed, the task had already ended, or the wait ran out. */
export type BoundedAbortOutcome = "ended" | "stopped" | "timeout";

/** An abort that lost to the task's own end: the task is terminal, or its commit came first. */
const isEndedError = (error: unknown): boolean => {
  if (error instanceof HarnessCommitConflictError) {
    return true;
  }
  const code = isAPIError(error) ? error.code : undefined;
  return code === HARNESS_ERRORS.taskTerminal.code || code === HARNESS_ERRORS.commitConflict.code;
};

/**
 * Runs `abort` and waits for it at most `wait`. A task whose abort handlers (its own or a
 * descendant's) outlast the wait is reported as `timeout`, and the caller force-commits it, so no
 * handler that does not return can hold up a stop: the HTTP stop and recovery's stop of a turn a
 * Send now queued behind both go through this. The abort keeps running; its late failure is
 * logged by ref, since its text can carry database or host content.
 */
export const boundedAbort = async ({
  abort,
  taskId,
  wait,
}: {
  abort: () => Promise<unknown>;
  taskId: string;
  wait: Duration;
}): Promise<BoundedAbortOutcome> => {
  const aborting = abort()
    .then((): BoundedAbortOutcome => "stopped")
    .catch((error: unknown): BoundedAbortOutcome => {
      if (isEndedError(error)) {
        return "ended";
      }
      throw error;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), wait.toMillis());
  });
  let settled: BoundedAbortOutcome;
  try {
    settled = await Promise.race([aborting, timeout]);
  } finally {
    // An abort that fails at once must not leave its timer holding the process for the wait.
    clearTimeout(timer);
  }
  if (settled !== "timeout") {
    return settled;
  }
  logger.warn(`Task ${taskId} did not stop within ${wait.toMillis()}ms of the abort`);
  aborting.catch((error: unknown) => {
    logFailureRef({error, level: "warn", message: `Abort of task ${taskId} failed`});
  });
  return "timeout";
};
