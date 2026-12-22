import type {ScopedLogger} from "@terreno/api";
import type {ClientSession} from "mongoose";

import type {JobDocument} from "./modelTypes";

export interface JobsAdminPayloadViewInput {
  name: string;
  payload: unknown;
  payloadRedacted: boolean;
}

/** Projects job payload for admin list/detail responses. Omit/return undefined to hide payload. */
export type JobsAdminRedactPayload = (input: JobsAdminPayloadViewInput) => unknown | undefined;

export interface JobHandlerContext {
  jobId: string;
  log: ScopedLogger;
  signal: AbortSignal;
}

export interface JobScheduleDefinition {
  cron: string;
  timezone?: string;
}

export interface JobDefinition {
  handler: (payload: unknown, ctx: JobHandlerContext) => Promise<void>;
  retry?: {
    backoffMs?: number;
    backoffScheduleMs?: number[];
    maxAttempts?: number;
    maxBackoffMs?: number;
  };
  priority?: number;
  queue?: string;
  schedule?: JobScheduleDefinition;
  timeoutMs?: number;
}

export interface EnqueueJobParams {
  idempotencyKey?: string;
  /** Top-level payload keys stored as model refs; hydrated when the job runs. */
  modelRefKeys?: string[];
  name: string;
  payload: unknown;
  priority?: number;
  queue?: string;
  runAt?: Date;
  scheduleId?: string;
  /** Applied by uniqueness handling in a later task. */
  session?: ClientSession;
  /** Blocks a second job of this name with the same key for `forMs`; the key is stored hashed. */
  unique?: {forMs: number; key: string};
}

export interface JobRunnerStartOptions {
  /** Host surface passed to runners so they can resolve handlers and schedules without importing internals. */
  jobs: JobsRunnerHost;
  pollIntervalMs?: number;
  /** Queue name to concurrency; one claim loop per queue, at most N jobs in flight each. Omitted: one loop claims every queue. */
  queues?: Record<string, number>;
  signal: AbortSignal;
}

/** Public host surface for {@link JobRunner.start} — implemented by {@link JobsApp}. */
export interface JobsRunnerHost {
  getDefaultTimezone(): string;
  getDefinition(name: string): JobDefinition | undefined;
  getLockTtlMs(): number;
  reconcileSchedules(): Promise<void>;
  reconcileSchedulesIfDirty(): Promise<void>;
  tickSchedules(now?: Date): Promise<void>;
}

/**
 * Pluggable job dispatch and worker lifecycle.
 *
 * {@link enqueue} is invoked only after a **new** job row is persisted; idempotent
 * dedupe returns the existing row without redispatching. {@link MongoJobRunner} is
 * the default — its {@link enqueue} is a no-op because the poll loop claims Mongo rows.
 */
export interface JobRunner {
  readonly id: string;
  /** When true, {@link JobsApp} mounts the internal execute HTTP route (requires {@link JobsAppOptions.executeAuth}). */
  readonly requiresExecuteRoute?: boolean;
  /** Called by {@link JobsApp} in its constructor so the runner can execute jobs with the host. */
  attach?(host: JobsRunnerHost): void;
  enqueue(job: JobDocument): Promise<void>;
  /** Called when a job is defined, so a runner can warn about definitions it cannot honor. */
  onDefine?(name: string, definition: JobDefinition): void;
  start?(options: JobRunnerStartOptions): Promise<void>;
  stop?(): Promise<void>;
}
