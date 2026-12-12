import type mongoose from "mongoose";
import {publicDetail} from "../service/safeLog";
import type {
  HarnessApprovalRequest,
  HarnessCommit,
  HarnessMemo,
  HarnessTaskRuntime,
} from "../types/harness";
import type {HarnessCommitWrites} from "./commit";
import {harnessError} from "./errors";

/** Key of the engine-only runtime surface; never part of the public `rt`. */
export const HARNESS_INTERNAL_RUNTIME = Symbol("terreno.harness.internalRuntime");

/** Engine-only knobs of one commit. */
export interface HarnessCommitOptions {
  /** Recorded as the task span's output in place of the terminal result. */
  traceOutput?: unknown;
}

/** Engine-only extras built-in tasks (the agent turn) need beyond the public runtime. */
export interface HarnessInternalRuntime {
  /** `rt.approval` whose approvers come from `extension`'s `approvals` (tool hooks). */
  approvalFor: (extension: string) => HarnessApprovalRequest;
  /** `rt.commit` plus extra rows written in the same transaction. */
  commitWithWrites: (
    next: HarnessCommit<unknown, unknown>,
    writes?: HarnessCommitWrites,
    options?: HarnessCommitOptions
  ) => Promise<void>;
  /** A memo scoped to another task (the turn, for tool hooks), fenced on this run's lease. */
  memoFor: (scopeTaskId: mongoose.Types.ObjectId | string) => HarnessMemo;
}

/** Engine-only failure writes of built-in task definitions (definitions are frozen). */
const failureWritesByDefinition = new WeakMap<object, HarnessCommitWrites>();

/**
 * Run `writes` inside the commit that fails a task for good when its phase throws, so a
 * built-in task (the agent turn) settles what it owns in the same transaction as the failure.
 */
export const withFailureWrites = <Definition extends object>(
  definition: Definition,
  writes: HarnessCommitWrites
): Definition => {
  failureWritesByDefinition.set(definition, writes);
  return definition;
};

/** The failure writes `withFailureWrites` set on `definition`, if any. */
export const failureWritesOf = (definition: object): HarnessCommitWrites | undefined =>
  failureWritesByDefinition.get(definition);

type RuntimeWithInternals = HarnessTaskRuntime<unknown, unknown> & {
  [HARNESS_INTERNAL_RUNTIME]?: HarnessInternalRuntime;
};

/** The internal surface of a runtime built by the engine. Throws for any other object. */
export const internalRuntime = (
  rt: HarnessTaskRuntime<unknown, unknown>
): HarnessInternalRuntime => {
  const internals = (rt as RuntimeWithInternals)[HARNESS_INTERNAL_RUNTIME];
  if (!internals) {
    throw harnessError({
      detail: publicDetail("This runtime was not built by the harness engine"),
      kind: "internal",
    });
  }
  return internals;
};
