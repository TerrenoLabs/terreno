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
 * Wraps the session's commit and abort once: a successful commit hands the collected jobs to their
 * runners, and an abort (including the one before a transient-error retry) drops them.
 */
const watchSession = (session: ClientSession): void => {
  const commit = session.commitTransaction.bind(session);
  const abort = session.abortTransaction.bind(session);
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
