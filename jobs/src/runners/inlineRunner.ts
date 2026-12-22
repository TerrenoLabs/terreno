import {logger} from "@terreno/api";
import {DateTime} from "luxon";

import {executeJobById} from "../jobExecutor";
import type {JobDocument} from "../modelTypes";
import type {JobDefinition, JobRunner, JobRunnerStartOptions, JobsRunnerHost} from "../types";

const INLINE_ATTEMPT_TIMEOUT_MS = 30 * 60 * 1_000;

/**
 * Runs one attempt of each job inside `dispatch`, for local development and tests.
 *
 * `enqueue` resolves after the attempt, and never rejects for a handler failure: the executor
 * records the failure on the row (pending with a later `runAt`, or dead). Jobs that are not due
 * yet stay pending, and no poll loop or scheduler runs.
 */
export class InlineRunner implements JobRunner {
  readonly id = "inline";
  private host: JobsRunnerHost | undefined;

  attach(host: JobsRunnerHost): void {
    this.host = host;
  }

  onDefine(name: string, definition: JobDefinition): void {
    if (!definition.schedule) {
      return;
    }
    logger.warn(`[jobs] Schedules do not run under InlineRunner; job "${name}" will not tick`);
  }

  async enqueue(job: JobDocument): Promise<void> {
    if (!this.host) {
      throw new Error("InlineRunner is not attached to a JobsApp");
    }
    if (DateTime.fromJSDate(job.runAt) > DateTime.utc()) {
      return;
    }

    try {
      await executeJobById({
        host: this.host,
        jobId: job._id.toString(),
        signal: AbortSignal.timeout(INLINE_ATTEMPT_TIMEOUT_MS),
      });
    } catch (error: unknown) {
      logger.error(`[jobs] Inline run of job ${job._id.toString()} failed: ${String(error)}`);
    }
  }

  /** There is no poll loop, so the worker lifecycle has nothing to run. */
  async start(_options: JobRunnerStartOptions): Promise<void> {}
}
