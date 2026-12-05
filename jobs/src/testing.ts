import type {TerrenoJob} from "./defineJob";
import {getDispatchInterceptor, setDispatchInterceptor} from "./dispatchInterceptor";
import type {JobDocument} from "./modelTypes";

export interface RecordedDispatch {
  name: string;
  options: Record<string, unknown>;
  payload: unknown;
}

// noExplicitAny: accepts a job of any payload type; TerrenoJob is invariant in P
// biome-ignore lint/suspicious/noExplicitAny: accepts a job of any payload type
type AnyJob = TerrenoJob<any> | string;

// noExplicitAny: callers narrow the payload inside the predicate
// biome-ignore lint/suspicious/noExplicitAny: callers narrow the payload inside the predicate
type PayloadPredicate = (payload: any) => boolean;

export interface FakeJobs {
  assertDispatched: (job: AnyJob, predicate?: PayloadPredicate) => void;
  assertDispatchedTimes: (job: AnyJob, times: number) => void;
  assertNotDispatched: (job: AnyJob, predicate?: PayloadPredicate) => void;
  dispatched: (job?: AnyJob) => RecordedDispatch[];
  restore: () => void;
}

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
