import {APIError} from "@terreno/api";
import {DateTime} from "luxon";
import type {ClientSession} from "mongoose";

import {getDispatchInterceptor, toRecordedOptions} from "./dispatchInterceptor";
import {type Duration, parseDuration} from "./duration";
import {getJobsService} from "./jobsService";
import {encodeModelRefs} from "./modelRefs";
import type {JobDocument} from "./modelTypes";
import type {JobDefinition, JobHandlerContext, JobScheduleDefinition} from "./types";

export interface DispatchOptions {
  /** Run after this long. Give either `delay` or `runAt`, not both. */
  delay?: Duration;
  idempotencyKey?: string;
  priority?: number;
  queue?: string;
  runAt?: Date;
  /** Write the job row in this transaction; the runner is called only after it commits. */
  session?: ClientSession;
}

export interface DefineJobParams<P extends object> {
  handler: (payload: P, ctx: JobHandlerContext) => Promise<void>;
  name: string;
  priority?: number;
  queue?: string;
  retry?: {backoff?: Duration | Duration[]; maxAttempts?: number; maxBackoff?: Duration};
  /** A cron tick enqueues an empty payload, so only a job whose payload may be `{}` can have one. */
  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty payload a cron tick enqueues
  schedule?: {} extends P ? JobScheduleDefinition : never;
  timeout?: Duration;
  /** Blocks a second dispatch with the same key for this long, or until the first job finishes. */
  unique?: {for: Duration; key: (payload: P) => string};
}

export interface TerrenoJob<P extends object> {
  dispatch(payload: P, opts?: DispatchOptions): Promise<JobDocument>;
  readonly name: string;
}

const definitions = new WeakMap<object, JobDefinition>();

/** Returns the stored definition of a job made by {@link defineJob}, for `JobsApp.define`. */
export const getTerrenoJobDefinition = (job: TerrenoJob<never>): JobDefinition => {
  const definition = definitions.get(job);
  if (!definition) {
    throw new APIError({status: 400, title: "Not a job made by defineJob"});
  }
  return definition;
};

const resolveRunAt = (opts: DispatchOptions | undefined): Date | undefined => {
  if (opts?.delay !== undefined && opts.runAt !== undefined) {
    throw new APIError({status: 400, title: "Use delay or runAt, not both"});
  }
  if (opts?.delay !== undefined) {
    return DateTime.utc()
      .plus({milliseconds: parseDuration(opts.delay)})
      .toJSDate();
  }
  return opts?.runAt;
};

const toBackoffSchedule = (schedule: Duration[]): number[] => {
  try {
    return schedule.map(parseDuration);
  } catch {
    throw new APIError({status: 400, title: "Invalid backoff schedule"});
  }
};

export const defineJob = <P extends object>(params: DefineJobParams<P>): TerrenoJob<P> => {
  const uniqueForMs = params.unique ? parseDuration(params.unique.for) : undefined;
  const {backoff, maxAttempts, maxBackoff} = params.retry ?? {};
  const definition: JobDefinition = {
    handler: params.handler as JobDefinition["handler"],
    retry: params.retry
      ? {
          ...(backoff !== undefined && !Array.isArray(backoff)
            ? {backoffMs: parseDuration(backoff)}
            : {}),
          ...(Array.isArray(backoff) ? {backoffScheduleMs: toBackoffSchedule(backoff)} : {}),
          ...(maxAttempts !== undefined ? {maxAttempts} : {}),
          ...(maxBackoff !== undefined ? {maxBackoffMs: parseDuration(maxBackoff)} : {}),
        }
      : undefined,
    schedule: params.schedule,
    ...(params.priority !== undefined ? {priority: params.priority} : {}),
    ...(params.queue !== undefined ? {queue: params.queue} : {}),
    ...(params.timeout !== undefined ? {timeoutMs: parseDuration(params.timeout)} : {}),
  };

  const job: TerrenoJob<P> = {
    dispatch: async (payload: P, opts?: DispatchOptions): Promise<JobDocument> => {
      const interceptor = getDispatchInterceptor();
      if (interceptor) {
        return interceptor({
          name: params.name,
          options: toRecordedOptions(opts),
          payload,
        });
      }
      const runAt = resolveRunAt(opts);
      const {modelRefKeys, payload: storedPayload} = encodeModelRefs(payload);
      return getJobsService().enqueue({
        idempotencyKey: opts?.idempotencyKey,
        modelRefKeys,
        name: params.name,
        payload: storedPayload,
        priority: opts?.priority,
        queue: opts?.queue,
        runAt,
        session: opts?.session,
        ...(params.unique && uniqueForMs !== undefined
          ? {unique: {forMs: uniqueForMs, key: params.unique.key(payload)}}
          : {}),
      });
    },
    name: params.name,
  };
  definitions.set(job, definition);
  return job;
};
