/**
 * Announces new consent versions. A `ConsentForm.versionEvent` is recorded as `pending` when a
 * version is created; this module claims each event atomically, walks the audience in batches,
 * calls the app's hook, and optionally sends built-in (deliberately generic) email and push.
 */

import {randomUUID} from "node:crypto";

import {DateTime} from "luxon";

import type {TerrenoUserModel} from "./auth";
import {type ConsentAudienceUser, listConsentAudience} from "./consentAudience";
import type {ResolveConsentForms} from "./consentStatus";
import {logger} from "./logger";
import {ConsentForm} from "./models/consentForm";
import type {ConsentFormDocument} from "./types/consentForm";

const DEFAULT_BATCH_SIZE = 500;
const STALE_CLAIM_MINUTES = 15;
const GUARD_INTERVAL_MS = 30_000;
// Well under the stale cutoff, so a slow hook or send never lets another worker reclaim the event.
const HEARTBEAT_INTERVAL_MS = 60_000;

export interface ConsentVersionPublishedEvent {
  /** `${form._id}:${form.version}`, stable across reclaims so hooks can dedupe. */
  eventId: string;
  form: ConsentFormDocument;
  previousForm: ConsentFormDocument | null;
  notify: boolean;
  users: ConsentAudienceUser[];
  batch: {index: number; isLast: boolean};
}

export interface ConsentNotificationMessage {
  subject: string;
  text: string;
  pushTitle: string;
  pushBody: string;
}

export interface ConsentNotificationsOptions {
  /** The second argument names the recipient so preference checks (beforeSend) can apply. */
  sendMail?: (
    message: {to: string; subject: string; text: string},
    options?: {userId: string}
  ) => Promise<unknown>;
  sendPushToUser?: (message: {
    userId: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
  }) => Promise<unknown>;
  buildMessage?: (form: ConsentFormDocument) => ConsentNotificationMessage;
}

export interface DispatchConsentVersionsOptions {
  userModel: TerrenoUserModel;
  resolveConsentForms?: ResolveConsentForms;
  onConsentVersionPublished?: (event: ConsentVersionPublishedEvent) => void | Promise<void>;
  notifications?: ConsentNotificationsOptions;
  audienceBatchSize?: number;
  /** How often a running dispatch refreshes its claim. Defaults to one minute. */
  heartbeatIntervalMs?: number;
}

export interface DispatchConsentVersionsResult {
  dispatched: string[];
  skipped: string[];
}

// Titles and slugs can reveal treatment, so the default copy never names the form.
const DEFAULT_MESSAGE: ConsentNotificationMessage = {
  pushBody: "Open the app to review what changed.",
  pushTitle: "Consent form updated",
  subject: "A consent form was updated",
  text: "We've updated a consent form. Open the app to review what changed.",
};

/**
 * The class of a failure, such as `MissingSchemaError`. Messages and stacks are left out: app
 * callbacks can echo recipient or credential text into them.
 */
export const nameOfError = (error: unknown): string =>
  error instanceof Error ? error.name : "NonError";

/** Atomically claims the oldest pending (or stale processing) event, or returns null. */
const claimNextEvent = async (claimToken: string): Promise<ConsentFormDocument | null> => {
  const now = DateTime.now().toJSDate();
  const staleBefore = DateTime.now().minus({minutes: STALE_CLAIM_MINUTES}).toJSDate();
  return (await ConsentForm.findOneAndUpdate(
    {
      $or: [
        {"versionEvent.status": "pending"},
        {"versionEvent.claimedAt": {$lt: staleBefore}, "versionEvent.status": "processing"},
      ],
    },
    {
      $set: {
        "versionEvent.claimedAt": now,
        "versionEvent.claimToken": claimToken,
        "versionEvent.status": "processing",
      },
    },
    {new: true, sort: {version: 1}}
  )) as ConsentFormDocument | null;
};

/** Raised when another worker reclaimed the event, so this worker must stop all work on it. */
class ClaimLostError extends Error {}

/** Raised when the form was deactivated or soft-deleted while its event was queued. */
class FormWithdrawnError extends Error {}

/** Only the worker holding the claim token may finish the event; a reclaimed worker is a no-op. */
const markDone = async (form: ConsentFormDocument, claimToken: string): Promise<void> => {
  await ConsentForm.updateOne(
    {_id: form._id, "versionEvent.claimToken": claimToken},
    {$set: {"versionEvent.completedAt": DateTime.now().toJSDate(), "versionEvent.status": "done"}}
  );
};

interface DispatchProgress {
  afterUserId?: string;
  nextBatchIndex: number;
}

/**
 * Heartbeat and fence in one step. Refreshes the claim only while this worker still owns it, and
 * rechecks that the form is still owed to users. Throws so callers stop sending immediately.
 * Passing progress records the last finished batch so a reclaimed event resumes after it.
 */
const checkpoint = async (
  form: ConsentFormDocument,
  claimToken: string,
  progress?: DispatchProgress
): Promise<void> => {
  const progressFields: Record<string, unknown> = {};
  if (progress) {
    progressFields["versionEvent.nextBatchIndex"] = progress.nextBatchIndex;
  }
  if (progress?.afterUserId) {
    progressFields["versionEvent.afterUserId"] = progress.afterUserId;
  }
  const refreshed = await ConsentForm.updateOne(
    {_id: form._id, "versionEvent.claimToken": claimToken},
    {$set: {"versionEvent.claimedAt": DateTime.now().toJSDate(), ...progressFields}}
  );
  if (refreshed.matchedCount === 0) {
    throw new ClaimLostError("claim lost");
  }
  // The soft-delete plugin does not filter raw collection reads, so a deleted form is visible.
  const current = await ConsentForm.collection.findOne(
    {_id: form._id},
    {projection: {active: 1, deleted: 1}}
  );
  if (current?.active !== true || current.deleted === true || (await isSuperseded(form))) {
    throw new FormWithdrawnError("form withdrawn");
  }
};

/** True when a newer active version of the slug replaced this one before it was announced. */
const isSuperseded = async (form: ConsentFormDocument): Promise<boolean> => {
  const newer = await ConsentForm.exists({
    active: true,
    slug: form.slug,
    version: {$gt: form.version},
  });
  return Boolean(newer);
};

/** The highest version below this one, including soft-deleted ones, or null. */
const findPreviousForm = async (form: ConsentFormDocument): Promise<ConsentFormDocument | null> => {
  const [previous] = await ConsentForm.find({
    deleted: {$in: [true, false]},
    slug: form.slug,
    version: {$lt: form.version},
  })
    .sort({version: -1})
    .limit(1);
  return (previous as ConsentFormDocument | undefined) ?? null;
};

/** Sends the built-in email and push for one batch. A failing send never stops the others. */
const notifyBatch = async ({
  form,
  notifications,
  users,
  guard,
}: {
  form: ConsentFormDocument;
  notifications: ConsentNotificationsOptions;
  users: ConsentAudienceUser[];
  guard: () => Promise<void>;
}): Promise<void> => {
  const {sendMail, sendPushToUser, buildMessage} = notifications;
  if (!sendMail && !sendPushToUser) {
    return;
  }
  const message = buildMessage ? buildMessage(form) : DEFAULT_MESSAGE;
  for (const user of users) {
    // Stops sending as soon as another worker owns the event or the form was withdrawn.
    await guard();
    // Provider errors can carry addresses or credentials, so only a stable label is logged.
    if (sendMail && user.email) {
      try {
        await sendMail(
          {subject: message.subject, text: message.text, to: user.email},
          {userId: user.userId}
        );
      } catch {
        logger.error("Consent version email failed", {reason: "send_failed", userId: user.userId});
      }
    }
    if (sendPushToUser) {
      try {
        await sendPushToUser({
          body: message.pushBody,
          data: {consentFormId: form._id.toString(), version: form.version},
          title: message.pushTitle,
          userId: user.userId,
        });
      } catch {
        logger.error("Consent version push failed", {reason: "send_failed", userId: user.userId});
      }
    }
  }
};

/**
 * Refreshes the claim on a timer while the event runs, so a hook or send that outlasts the stale
 * cutoff keeps its ownership. Losing the claim here is detected by the next checkpoint.
 */
const withHeartbeat = async (
  form: ConsentFormDocument,
  claimToken: string,
  intervalMs: number,
  run: () => Promise<void>
): Promise<void> => {
  const timer = setInterval(() => {
    ConsentForm.updateOne(
      {_id: form._id, "versionEvent.claimToken": claimToken},
      {$set: {"versionEvent.claimedAt": DateTime.now().toJSDate()}}
    ).catch(() => {
      logger.warn("Consent version heartbeat failed", {reason: "heartbeat_failed"});
    });
  }, intervalMs);
  try {
    await run();
  } finally {
    clearInterval(timer);
  }
};

const dispatchEvent = async (
  form: ConsentFormDocument,
  claimToken: string,
  options: DispatchConsentVersionsOptions
): Promise<void> =>
  withHeartbeat(form, claimToken, options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS, () =>
    runDispatch(form, claimToken, options)
  );

const runDispatch = async (
  form: ConsentFormDocument,
  claimToken: string,
  options: DispatchConsentVersionsOptions
): Promise<void> => {
  const {
    userModel,
    resolveConsentForms,
    onConsentVersionPublished,
    notifications,
    audienceBatchSize = DEFAULT_BATCH_SIZE,
  } = options;
  const eventId = `${form._id.toString()}:${form.version}`;
  const notify = Boolean(form.versionEvent?.notify);
  const previousForm = await findPreviousForm(form);

  // Throttled so a long batch heartbeats without a write per user.
  let lastCheckpoint = 0;
  const guard = async (): Promise<void> => {
    const now = DateTime.now().toMillis();
    if (now - lastCheckpoint < GUARD_INTERVAL_MS) {
      return;
    }
    lastCheckpoint = now;
    await checkpoint(form, claimToken);
  };

  // Look one batch ahead so the last batch can be flagged. A reclaimed event resumes after the
  // last batch it finished, so users already notified are not notified again.
  let resumeAfterUserId = form.versionEvent?.afterUserId;
  const audience = listConsentAudience({
    afterUserId: resumeAfterUserId,
    batchSize: audienceBatchSize,
    form,
    resolveConsentForms,
    userModel,
  });
  let current = await audience.next();
  let index = form.versionEvent?.nextBatchIndex ?? 0;
  let sawBatch = false;
  while (!current.done || !sawBatch) {
    const next = current.done ? current : await audience.next();
    const users = current.done ? [] : current.value;
    const isLast = Boolean(next.done);
    sawBatch = true;

    // Every batch rechecks ownership and eligibility before any hook call or send.
    lastCheckpoint = DateTime.now().toMillis();
    await checkpoint(form, claimToken);

    if (onConsentVersionPublished) {
      try {
        await onConsentVersionPublished({
          batch: {index, isLast},
          eventId,
          form,
          notify,
          previousForm,
          users,
        });
      } catch (error) {
        logger.error("onConsentVersionPublished hook failed", {
          batch: index,
          errorName: nameOfError(error),
          eventId,
          reason: "hook_failed",
        });
      }
    }
    if (notify && notifications) {
      // The hook may have run long, so recheck before the first send of the batch.
      lastCheckpoint = DateTime.now().toMillis();
      await checkpoint(form, claimToken);
      await notifyBatch({form, guard, notifications, users});
    }
    resumeAfterUserId = users.at(-1)?.userId ?? resumeAfterUserId;
    lastCheckpoint = DateTime.now().toMillis();
    await checkpoint(form, claimToken, {
      afterUserId: resumeAfterUserId,
      nextBatchIndex: index + 1,
    });

    index += 1;
    if (isLast) {
      break;
    }
    current = next;
  }
};

/**
 * Runs every pending or stale consent version event once. Safe to call concurrently: a claim is
 * atomic, so each event is dispatched by one caller. Call it from a cron when the in-process
 * timer is off.
 */
export const dispatchPendingConsentVersions = async (
  options: DispatchConsentVersionsOptions
): Promise<DispatchConsentVersionsResult> => {
  const result: DispatchConsentVersionsResult = {dispatched: [], skipped: []};
  while (true) {
    const claimToken = randomUUID();
    const form = await claimNextEvent(claimToken);
    if (!form) {
      return result;
    }
    const formId = form._id.toString();
    try {
      // A form withdrawn before the sweep owes nobody anything, so it is closed unannounced.
      if (form.active !== true || form.deleted === true || (await isSuperseded(form))) {
        await markDone(form, claimToken);
        result.skipped.push(formId);
        continue;
      }
      await dispatchEvent(form, claimToken, options);
      await markDone(form, claimToken);
      result.dispatched.push(formId);
    } catch (error) {
      if (error instanceof FormWithdrawnError) {
        await markDone(form, claimToken);
        result.skipped.push(formId);
        continue;
      }
      if (error instanceof ClaimLostError) {
        // Another worker owns the event now; leave it alone.
        result.skipped.push(formId);
        continue;
      }
      // Leave the event processing; it is reclaimed once its heartbeat goes stale.
      logger.error("Consent version dispatch failed", {
        errorName: nameOfError(error),
        formId,
        reason: "dispatch_failed",
      });
      return result;
    }
  }
};
