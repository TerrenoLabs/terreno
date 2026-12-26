import {logger} from "@terreno/api";

import {claimDueJob, runClaimedJob} from "../jobExecutor";
import type {JobDocument} from "../modelTypes";
import type {JobRunner, JobRunnerStartOptions} from "../types";

const DEFAULT_POLL_INTERVAL_MS = 1_000;

/** @internal */
export {getWorkerId, hasWorkerIdPrefix} from "../claimLock";

const waitForAbortOrTimeout = (signal: AbortSignal, timeoutMs: number): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, timeoutMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };

    signal.addEventListener("abort", onAbort, {once: true});
  });

// Legacy rows have no `queue`; they belong to `default` ($in with null also matches a missing field).
const buildQueueMatch = (queue: string): string | {$in: (string | null)[]} =>
  queue === "default" ? {$in: ["default", null]} : queue;

export class MongoJobRunner implements JobRunner {
  readonly id = "mongo";
  private pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  private running = false;
  private stopResolve: (() => void) | undefined;

  async enqueue(_job: JobDocument): Promise<void> {
    // Mongo persistence happens before dispatch; the poller picks up the row.
  }

  async start(options: JobRunnerStartOptions): Promise<void> {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.running = true;

    // Without `queues`, one lane claims every queue; otherwise each queue gets its own lanes.
    const lanes: Promise<void>[] = options.queues
      ? Object.entries(options.queues).flatMap(([queue, concurrency]) =>
          Array.from({length: concurrency}, () => this.runLane(options, queue))
        )
      : [this.runLane(options)];

    try {
      await Promise.all([this.runScheduler(options), ...lanes]);
    } finally {
      this.running = false;
      this.stopResolve?.();
      this.stopResolve = undefined;
    }
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
  }

  // Schedules tick once per poll interval for the whole process, not once per queue lane.
  private async runScheduler(options: JobRunnerStartOptions): Promise<void> {
    while (!options.signal.aborted) {
      try {
        await options.jobs.reconcileSchedulesIfDirty();
        await options.jobs.tickSchedules();
      } catch (error: unknown) {
        logger.error(`[jobs] Schedule tick failed: ${String(error)}`);
      }
      await waitForAbortOrTimeout(options.signal, this.pollIntervalMs);
    }
  }

  private async runLane(options: JobRunnerStartOptions, queue?: string): Promise<void> {
    while (!options.signal.aborted) {
      let processed = false;
      try {
        processed = await this.processNext(options, queue);
      } catch (error: unknown) {
        logger.error(`[jobs] Claim failed: ${String(error)}`);
      }
      if (!processed) {
        await waitForAbortOrTimeout(options.signal, this.pollIntervalMs);
      }
    }
  }

  private async processNext(options: JobRunnerStartOptions, queue?: string): Promise<boolean> {
    const claimed = await claimDueJob({
      filter: queue === undefined ? {} : {queue: buildQueueMatch(queue)},
      lockTtlMs: options.jobs.getLockTtlMs(),
      sort: {priority: -1, runAt: 1},
    });

    if (!claimed) {
      return false;
    }

    if (claimed.kind === "dead") {
      return true;
    }

    // A failure to finalize one job (for example a lost lease) must not end the poll loop.
    try {
      await runClaimedJob({
        claim: claimed.claim,
        host: options.jobs,
        job: claimed.job,
        signal: options.signal,
      });
    } catch (error: unknown) {
      logger.error(`[jobs] Failed to finalize job ${claimed.job._id.toString()}: ${String(error)}`);
    }
    return true;
  }
}
