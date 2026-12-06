import {createHash} from "node:crypto";
import {APIError, NotFoundError} from "@terreno/api";
import {DateTime} from "luxon";
import mongoose, {type ClientSession} from "mongoose";
import {abortActiveJobExecution} from "./activeJobExecution";
import {dispatchAfterCommit} from "./afterCommitDispatch";
import {dispatchJobToRunner} from "./dispatchCompensation";
import {getDispatchInterceptor} from "./dispatchInterceptor";
import {Job} from "./models/job";
import {JobSchedule} from "./models/jobSchedule";
import type {JobDocument, JobScheduleDocument} from "./modelTypes";
import {DEFAULT_BACKOFF_MS, DEFAULT_MAX_BACKOFF_MS} from "./retryBackoff";
import {InlineRunner} from "./runners/inlineRunner";
import {
  computeInitialNextRunAt,
  resolveScheduleTimezone,
  validateScheduleDefinition,
} from "./scheduleCron";
import {tickDueSchedules} from "./scheduler";
import type {EnqueueJobParams, JobDefinition, JobRunner} from "./types";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_TIMEZONE = "UTC";
const UNKNOWN_JOB_NAME_TITLE = "Unknown job name";

const QUEUE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_QUEUE = "default";

/** The session of the surrounding `connection.transaction()` when Mongoose's async local storage is on. */
const currentTransactionSession = (): ClientSession | undefined => {
  const storage = (
    mongoose as unknown as {
      transactionAsyncLocalStorage?: {getStore(): {session?: ClientSession} | undefined};
    }
  ).transactionAsyncLocalStorage;
  return storage?.getStore()?.session ?? undefined;
};

const findOneInSession = async (
  query: Record<string, unknown>,
  session: ClientSession | undefined
): Promise<JobDocument | null> => {
  const rows = await Job.find(query).session(session ?? null);
  if (rows.length > 1) {
    throw new APIError({status: 500, title: "findOne query returned multiple documents"});
  }
  return rows[0] ?? null;
};

const isLiveHolder = (holder: JobDocument): boolean =>
  !TERMINAL_STATUSES.has(holder.status) &&
  holder.uniqueUntil !== undefined &&
  holder.uniqueUntil.getTime() > Date.now();

const assertValidQueue = (queue: string): void => {
  if (typeof queue !== "string" || !QUEUE_NAME_PATTERN.test(queue)) {
    throw new APIError({status: 400, title: "Invalid queue name"});
  }
};

const assertValidPriority = (priority: number): void => {
  if (!Number.isInteger(priority) || priority < -100 || priority > 100) {
    throw new APIError({status: 400, title: "Invalid priority"});
  }
};

const assertValidDefinition = (definition: JobDefinition): void => {
  const schedule = definition.retry?.backoffScheduleMs;
  if (schedule && (schedule.length === 0 || schedule.some((ms) => !(ms > 0)))) {
    throw new APIError({status: 400, title: "Invalid backoff schedule"});
  }
  if (definition.timeoutMs !== undefined && !(definition.timeoutMs > 0)) {
    throw new APIError({status: 400, title: "Invalid timeout"});
  }
  if (definition.queue !== undefined) {
    assertValidQueue(definition.queue);
  }
  if (definition.priority !== undefined) {
    assertValidPriority(definition.priority);
  }
};

const isDuplicateKeyError = (error: unknown): boolean =>
  Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as {code: unknown}).code === 11_000
  );

const TERMINAL_STATUSES = new Set(["cancelled", "completed", "dead", "failed"]);

const hashUniqueKey = (key: unknown): string => {
  if (typeof key !== "string" || key.length === 0) {
    throw new APIError({status: 400, title: "Invalid unique key"});
  }
  return createHash("sha256").update(key).digest("hex");
};

export class JobsService {
  private readonly defaultTimezone: string;
  private readonly definitions = new Map<string, JobDefinition>();
  private readonly lockTtlMs: number;
  private readonly runner: JobRunner | undefined;
  private schedulesDirty = false;

  constructor(options?: {defaultTimezone?: string; lockTtlMs?: number; runner?: JobRunner}) {
    this.defaultTimezone = options?.defaultTimezone ?? DEFAULT_TIMEZONE;
    this.lockTtlMs = options?.lockTtlMs ?? 15 * 60 * 1000;
    this.runner = options?.runner;
  }

  define(name: string, definition: JobDefinition): void {
    assertValidDefinition(definition);
    if (definition.schedule) {
      validateScheduleDefinition({
        cron: definition.schedule.cron,
        defaultTimezone: this.defaultTimezone,
        scheduleTimezone: definition.schedule.timezone,
      });
    }

    this.definitions.set(name, definition);
  }

  getDefinition(name: string): JobDefinition | undefined {
    return this.definitions.get(name);
  }

  getDefaultTimezone(): string {
    return this.defaultTimezone;
  }

  getLockTtlMs(): number {
    return this.lockTtlMs;
  }

  isSchedulesDirty(): boolean {
    return this.schedulesDirty;
  }

  markSchedulesDirty(): void {
    this.schedulesDirty = true;
  }

  async reconcileSchedulesIfDirty(): Promise<void> {
    if (!this.schedulesDirty) {
      return;
    }

    await this.reconcileSchedules();
  }

  async reconcileSchedules(): Promise<void> {
    for (const [name, definition] of this.definitions) {
      if (!definition.schedule) {
        continue;
      }

      const timezone = resolveScheduleTimezone({
        defaultTimezone: this.defaultTimezone,
        scheduleTimezone: definition.schedule.timezone,
      });
      const cron = definition.schedule.cron;
      const existing = await JobSchedule.findOneOrNone({name});

      if (!existing) {
        await JobSchedule.findOneAndUpdate(
          {name},
          {
            $setOnInsert: {
              cron,
              enabled: true,
              handlerName: name,
              nextRunAt: computeInitialNextRunAt(cron, timezone),
              timezone,
            },
          },
          {upsert: true}
        );
        continue;
      }

      const cronTimezoneChanged = existing.cron !== cron || existing.timezone !== timezone;

      const update: {
        cron: string;
        handlerName: string;
        nextRunAt?: Date;
        timezone: string;
      } = {
        cron,
        handlerName: name,
        timezone,
      };

      if (cronTimezoneChanged) {
        update.nextRunAt = computeInitialNextRunAt(cron, timezone);
      }

      await JobSchedule.updateOne({_id: existing._id}, {$set: update});
    }

    this.schedulesDirty = false;
  }

  async tickSchedules(now?: Date): Promise<void> {
    await tickDueSchedules({
      jobsService: this,
      now,
    });
  }

  async enqueue(params: EnqueueJobParams): Promise<JobDocument> {
    const interceptor = getDispatchInterceptor();
    if (interceptor) {
      const {name, payload, ...options} = params;
      return interceptor({name, options, payload});
    }

    const definition = this.definitions.get(params.name);
    if (!definition) {
      throw new APIError({status: 400, title: UNKNOWN_JOB_NAME_TITLE});
    }

    const queue = params.queue ?? definition.queue ?? DEFAULT_QUEUE;
    const priority = params.priority ?? definition.priority ?? 0;
    assertValidQueue(queue);
    assertValidPriority(priority);
    const backoffScheduleMs = definition.retry?.backoffScheduleMs;
    const runAt = params.runAt ?? DateTime.utc().toJSDate();
    const maxAttempts = definition.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const backoffMs = definition.retry?.backoffMs ?? DEFAULT_BACKOFF_MS;
    const maxBackoffMs = definition.retry?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    const idempotencyKey = params.idempotencyKey?.trim();
    const session = params.session ?? currentTransactionSession();

    if (idempotencyKey) {
      const existing = await findOneInSession({idempotencyKey, name: params.name}, session);
      if (existing) {
        return existing;
      }
    }

    const uniqueKey = params.unique ? hashUniqueKey(params.unique.key) : undefined;
    const uniqueForMs = params.unique?.forMs ?? 0;

    // A duplicate-key error aborts a transaction, so inside one the holder is looked up first.
    if (session && uniqueKey) {
      const holder = await findOneInSession(
        {name: params.name, uniqueActive: true, uniqueKey},
        session
      );
      if (holder) {
        if (isLiveHolder(holder)) {
          return holder;
        }
        await Job.updateOne({_id: holder._id}, {$unset: {uniqueActive: ""}}, {session});
      }
    }

    const createPayload = {
      attemptCount: 0,
      backoffMs,
      maxAttempts,
      maxBackoffMs,
      name: params.name,
      ...(params.modelRefKeys?.length ? {modelRefKeys: params.modelRefKeys} : {}),
      payload: params.payload,
      payloadRedacted: false,
      priority,
      queue,
      runAt,
      status: "pending" as const,
      ...(backoffScheduleMs ? {backoffScheduleMs} : {}),
      ...(idempotencyKey ? {idempotencyKey} : {}),
      ...(params.scheduleId ? {scheduleId: new mongoose.Types.ObjectId(params.scheduleId)} : {}),
    };

    let job: JobDocument | undefined;
    for (let attempt = 0; attempt < 3 && !job; attempt++) {
      try {
        const doc = {
          ...createPayload,
          ...(uniqueKey
            ? {
                uniqueActive: true,
                uniqueKey,
                uniqueUntil: DateTime.utc().plus({milliseconds: uniqueForMs}).toJSDate(),
              }
            : {}),
        };
        job = session ? (await Job.create([doc], {session}))[0] : await Job.create(doc);
      } catch (error: unknown) {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }
        if (session?.inTransaction()) {
          // The transaction is aborted, so nothing may be read or written outside it here. The
          // label makes the transaction helper rerun the callback, where the in-session lookup
          // finds the winner.
          (error as {addErrorLabel?: (label: string) => void}).addErrorLabel?.(
            "TransientTransactionError"
          );
          throw error;
        }
        if (uniqueKey) {
          const holder = await Job.findOneOrNone({
            name: params.name,
            uniqueActive: true,
            uniqueKey,
          });
          if (holder) {
            const isLive =
              !TERMINAL_STATUSES.has(holder.status) &&
              holder.uniqueUntil !== undefined &&
              holder.uniqueUntil.getTime() > Date.now();
            if (isLive) {
              return holder;
            }
            await Job.updateOne({_id: holder._id}, {$unset: {uniqueActive: ""}});
            continue;
          }
          if (!idempotencyKey) {
            continue;
          }
        }
        if (!idempotencyKey) {
          throw error;
        }
        return Job.findExactlyOne({idempotencyKey, name: params.name});
      }
    }
    if (!job) {
      throw new APIError({status: 409, title: "Could not claim unique job"});
    }

    if (this.runner && session?.inTransaction()) {
      dispatchAfterCommit(session, this.runner, job);
      return job;
    }
    if (this.runner) {
      await dispatchJobToRunner(this.runner, job);
      // An inline attempt has already run, so the caller gets the row it settled into.
      if (this.runner instanceof InlineRunner) {
        return Job.findExactlyOne({_id: job._id});
      }
    }

    return job;
  }

  async adminRetryJob(jobId: string): Promise<{original: JobDocument; retry: JobDocument}> {
    if (!mongoose.isValidObjectId(jobId)) {
      throw new NotFoundError("Job not found");
    }

    const original = await Job.findOneOrNone({_id: jobId});
    if (!original) {
      throw new NotFoundError("Job not found");
    }

    if (original.retriedById) {
      throw new APIError({status: 409, title: "Job already retried"});
    }

    if (original.status !== "dead" && original.status !== "failed") {
      throw new APIError({
        detail: `Status is ${original.status}`,
        status: 400,
        title: "Job cannot be retried",
      });
    }

    const definition = this.definitions.get(original.name);
    if (!definition) {
      throw new APIError({status: 400, title: UNKNOWN_JOB_NAME_TITLE});
    }

    const now = DateTime.utc().toJSDate();
    const retry = await Job.create({
      attemptCount: 0,
      attempts: [],
      backoffMs: original.backoffMs,
      ...(original.backoffScheduleMs ? {backoffScheduleMs: original.backoffScheduleMs} : {}),
      maxAttempts: original.maxAttempts,
      maxBackoffMs: original.maxBackoffMs,
      ...(original.modelRefKeys?.length ? {modelRefKeys: original.modelRefKeys} : {}),
      name: original.name,
      payload: original.payload,
      payloadRedacted: original.payloadRedacted,
      priority: original.priority ?? 0,
      queue: original.queue ?? DEFAULT_QUEUE,
      retriedFromId: original._id,
      runAt: now,
      scheduleId: original.scheduleId,
      status: "pending",
    });

    const linked = await Job.findOneAndUpdate(
      {
        _id: original._id,
        retriedById: {$exists: false},
        status: {$in: ["dead", "failed"]},
      },
      {$set: {retriedById: retry._id}},
      {returnDocument: "after"}
    );

    if (!linked) {
      await Job.deleteOne({_id: retry._id});
      const current = await Job.findOneOrNone({_id: original._id});
      if (current?.retriedById) {
        throw new APIError({status: 409, title: "Job already retried"});
      }

      throw new APIError({status: 409, title: "Job state changed"});
    }

    if (this.runner) {
      await dispatchJobToRunner(this.runner, retry);
    }

    return {original: linked, retry};
  }

  async adminRequeueJob(jobId: string): Promise<JobDocument> {
    if (!mongoose.isValidObjectId(jobId)) {
      throw new NotFoundError("Job not found");
    }

    const now = DateTime.utc().toJSDate();
    const requeued = await Job.findOneAndUpdate(
      {
        _id: jobId,
        retriedById: {$exists: false},
        status: {$in: ["cancelled", "dead", "failed"]},
      },
      {
        $set: {runAt: now, status: "pending"},
        $unset: {lockedAt: "", lockedBy: ""},
      },
      {returnDocument: "after"}
    );

    if (!requeued) {
      const existing = await Job.findOneOrNone({_id: jobId});
      if (!existing) {
        throw new NotFoundError("Job not found");
      }

      if (existing.retriedById) {
        throw new APIError({status: 409, title: "Job already retried"});
      }

      throw new APIError({
        detail: `Status is ${existing.status}`,
        status: 400,
        title: "Job cannot be requeued",
      });
    }

    if (this.runner) {
      await dispatchJobToRunner(this.runner, requeued);
    }

    return requeued;
  }

  async adminCancelJob(jobId: string): Promise<JobDocument> {
    if (!mongoose.isValidObjectId(jobId)) {
      throw new NotFoundError("Job not found");
    }

    const cancelled = await Job.findOneAndUpdate(
      {
        _id: jobId,
        status: {$in: ["pending", "running", "scheduled"]},
      },
      {
        $set: {status: "cancelled"},
        $unset: {lockedAt: "", lockedBy: ""},
      },
      {returnDocument: "after"}
    );

    if (!cancelled) {
      const existing = await Job.findOneOrNone({_id: jobId});
      if (!existing) {
        throw new NotFoundError("Job not found");
      }

      throw new APIError({
        detail: `Status is ${existing.status}`,
        status: 400,
        title: "Job cannot be cancelled",
      });
    }

    abortActiveJobExecution(jobId);
    return cancelled;
  }

  async pauseSchedule(name: string): Promise<JobScheduleDocument> {
    const updated = await JobSchedule.findOneAndUpdate(
      {name},
      {$set: {enabled: false}},
      {returnDocument: "after"}
    );

    if (!updated) {
      throw new NotFoundError("Schedule not found");
    }

    return updated;
  }

  async resumeSchedule(name: string): Promise<JobScheduleDocument> {
    const updated = await JobSchedule.findOneAndUpdate(
      {name},
      {$set: {enabled: true}},
      {returnDocument: "after"}
    );

    if (!updated) {
      throw new NotFoundError("Schedule not found");
    }

    return updated;
  }
}

let registeredJobsService: JobsService | undefined;

export const getJobsService = (): JobsService => {
  if (!registeredJobsService) {
    throw new APIError({status: 500, title: "JobsApp is not registered"});
  }
  return registeredJobsService;
};

/** Returns the registered jobs service when `JobsApp` is mounted; otherwise `undefined`. */
export const tryGetJobsService = (): JobsService | undefined => registeredJobsService;

export const registerJobsService = (service: JobsService): void => {
  registeredJobsService = service;
};

/** Clears the process-wide jobs service. Tests use this so AdminApp falls back to in-process runs. */
export const unregisterJobsService = (): void => {
  registeredJobsService = undefined;
};
