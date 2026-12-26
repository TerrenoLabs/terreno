import type {TerrenoJob} from "./defineJob";
import {getDispatchInterceptor, setDispatchInterceptor} from "./dispatchInterceptor";
import type {JobDocument} from "./modelTypes";

export interface RecordedDispatch {
  name: string;
  options: Record<string, unknown>;
  payload: unknown;
}

/** A job made by `defineJob`, matched by name; the payload type comes from the job. */
type JobSelector<P extends object> = Pick<TerrenoJob<P>, "name">;

export interface FakeJobs {
  assertDispatched: {
    <P extends object>(job: TerrenoJob<P>, predicate?: (payload: P) => boolean): void;
    (job: string, predicate?: (payload: unknown) => boolean): void;
  };
  assertDispatchedTimes: (job: JobSelector<object> | string, times: number) => void;
  assertNotDispatched: {
    <P extends object>(job: TerrenoJob<P>, predicate?: (payload: P) => boolean): void;
    (job: string, predicate?: (payload: unknown) => boolean): void;
  };
  dispatched: (job?: JobSelector<object> | string) => RecordedDispatch[];
  restore: () => void;
}

type AnyJob = JobSelector<object> | string;
type PayloadPredicate = (payload: unknown) => boolean;

const nameOf = (job: AnyJob): string => (typeof job === "string" ? job : job.name);

const plural = (count: number): string => `${count} time${count === 1 ? "" : "s"}`;

/**
 * Records every dispatch (typed `dispatch`, string `enqueue`, and cron ticks) instead of writing a
 * job row. Call `restore()` when done; only one fake can be active at a time.
 */
export const fakeJobs = (): FakeJobs => {
  if (getDispatchInterceptor()) {
    throw new Error("fakeJobs is already active");
  }

  const recorded: RecordedDispatch[] = [];
  setDispatchInterceptor((dispatch): JobDocument => {
    recorded.push({name: dispatch.name, options: dispatch.options, payload: dispatch.payload});
    return {
      _id: undefined,
      name: dispatch.name,
      payload: dispatch.payload,
    } as unknown as JobDocument;
  });

  const dispatched = (job?: AnyJob): RecordedDispatch[] =>
    job === undefined ? [...recorded] : recorded.filter((entry) => entry.name === nameOf(job));

  const matching = (job: AnyJob, predicate?: PayloadPredicate): RecordedDispatch[] =>
    dispatched(job).filter((entry) => (predicate ? predicate(entry.payload) : true));

  return {
    assertDispatched: (job, predicate): void => {
      if (matching(job, predicate).length > 0) {
        return;
      }
      const total = dispatched(job).length;
      throw new Error(
        predicate
          ? `Expected ${nameOf(job)} to be dispatched with a matching payload, but none of its ${plural(total)} matched`
          : `Expected ${nameOf(job)} to be dispatched, but it was dispatched 0 times`
      );
    },
    assertDispatchedTimes: (job, times): void => {
      const count = dispatched(job).length;
      if (count !== times) {
        throw new Error(
          `Expected ${nameOf(job)} to be dispatched ${plural(times)}, but it was dispatched ${plural(count)}`
        );
      }
    },
    assertNotDispatched: (job, predicate): void => {
      const count = matching(job, predicate).length;
      if (count > 0) {
        throw new Error(
          `Expected ${nameOf(job)} not to be dispatched, but it was dispatched ${plural(count)}`
        );
      }
    },
    dispatched,
    restore: (): void => {
      setDispatchInterceptor(undefined);
    },
  };
};
