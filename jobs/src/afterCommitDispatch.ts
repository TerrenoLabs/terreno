import {logger} from "@terreno/api";
import type {ClientSession} from "mongoose";

import type {JobDocument} from "./modelTypes";
import type {JobRunner} from "./types";

interface PendingDispatch {
  job: JobDocument;
  runner: JobRunner;
}

const pendingBySession = new WeakMap<ClientSession, PendingDispatch[]>();

const dispatchAll = async (pending: PendingDispatch[]): Promise<void> => {
  for (const {job, runner} of pending) {
    try {
      await runner.enqueue(job);
    } catch (error: unknown) {
      logger.error(
        `[jobs] Dispatch failed after commit for job ${job._id.toString()}; the row stays pending: ${String(error)}`
      );
    }
  }
};

/**
 * Wraps the session once. A successful commit hands the collected jobs to their runners. Starting a
 * transaction or aborting one drops them: the driver's transient-error retry restarts a failed
 * transaction without calling abort, and a session can be reused after a failed commit, so jobs
 * from a rolled-back attempt must never reach a runner.
 */
const watchSession = (session: ClientSession): void => {
  const start = session.startTransaction.bind(session);
  const commit = session.commitTransaction.bind(session);
  const abort = session.abortTransaction.bind(session);
  session.startTransaction = (...args: Parameters<ClientSession["startTransaction"]>): void => {
    start(...args);
    pendingBySession.set(session, []);
  };
  session.commitTransaction = async (): Promise<void> => {
    await commit();
    const pending = pendingBySession.get(session) ?? [];
    pendingBySession.set(session, []);
    await dispatchAll(pending);
  };
  session.abortTransaction = async (): Promise<void> => {
    pendingBySession.set(session, []);
    await abort();
  };
};

/** Hands the job to its runner once the session's transaction has committed, never before. */
export const dispatchAfterCommit = (
  session: ClientSession,
  runner: JobRunner,
  job: JobDocument
): void => {
  const existing = pendingBySession.get(session);
  if (existing) {
    existing.push({job, runner});
    return;
  }
  pendingBySession.set(session, [{job, runner}]);
  watchSession(session);
};
