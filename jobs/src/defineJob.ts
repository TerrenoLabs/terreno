import {APIError} from "@terreno/api";
import {DateTime} from "luxon";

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
  runAt?: Date;
}

export interface DefineJobParams<P extends object> {
  handler: (payload: P, ctx: JobHandlerContext) => Promise<void>;
  name: string;
  retry?: {backoff?: Duration; maxAttempts?: number; maxBackoff?: Duration};
  schedule?: JobScheduleDefinition;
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

export const defineJob = <P extends object>(params: DefineJobParams<P>): TerrenoJob<P> => {
  const {backoff, maxAttempts, maxBackoff} = params.retry ?? {};
  const definition: JobDefinition = {
    handler: params.handler as JobDefinition["handler"],
    retry: params.retry
      ? {
          ...(backoff !== undefined ? {backoffMs: parseDuration(backoff)} : {}),
          ...(maxAttempts !== undefined ? {maxAttempts} : {}),
          ...(maxBackoff !== undefined ? {maxBackoffMs: parseDuration(maxBackoff)} : {}),
        }
      : undefined,
    schedule: params.schedule,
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
      const storedPayload = encodeModelRefs(payload);
      return getJobsService().enqueue({
        idempotencyKey: opts?.idempotencyKey,
        name: params.name,
        payload: storedPayload,
        runAt,
      });
    },
    name: params.name,
  };
  definitions.set(job, definition);
  return job;
};
