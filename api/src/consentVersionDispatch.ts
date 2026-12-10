/**
 * Announces new consent versions. A `ConsentForm.versionEvent` is recorded as `pending` when a
 * version is created; this module claims each event atomically, walks the audience in batches,
 * calls the app's hook, and optionally sends built-in (deliberately generic) email and push.
 */

import {DateTime} from "luxon";
import type {Model} from "mongoose";

import {type ConsentAudienceUser, listConsentAudience} from "./consentAudience";
import type {ResolveConsentForms} from "./consentStatus";
import {logger} from "./logger";
import {ConsentForm} from "./models/consentForm";
import type {ConsentFormDocument} from "./types/consentForm";

const DEFAULT_BATCH_SIZE = 500;
const STALE_CLAIM_MINUTES = 15;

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
  sendMail?: (message: {to: string; subject: string; text: string}) => Promise<unknown>;
  sendPushToUser?: (message: {
    userId: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
  }) => Promise<unknown>;
  buildMessage?: (form: ConsentFormDocument) => ConsentNotificationMessage;
}

export interface DispatchConsentVersionsOptions {
  // Wide on purpose: apps pass their own user model.
  // noExplicitAny: accepts any app user model
  // biome-ignore lint/suspicious/noExplicitAny: accepts any app user model
  userModel: Model<any>;
  resolveConsentForms?: ResolveConsentForms;
  onConsentVersionPublished?: (event: ConsentVersionPublishedEvent) => void | Promise<void>;
  notifications?: ConsentNotificationsOptions;
  audienceBatchSize?: number;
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

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Atomically claims the oldest pending (or stale processing) event, or returns null. */
const claimNextEvent = async (): Promise<ConsentFormDocument | null> => {
  const now = new Date();
  const staleBefore = DateTime.now().minus({minutes: STALE_CLAIM_MINUTES}).toJSDate();
  return (await ConsentForm.findOneAndUpdate(
    {
      $or: [
        {"versionEvent.status": "pending"},
        {"versionEvent.claimedAt": {$lt: staleBefore}, "versionEvent.status": "processing"},
      ],
    },
    {$set: {"versionEvent.claimedAt": now, "versionEvent.status": "processing"}},
    {new: true, sort: {version: 1}}
  )) as ConsentFormDocument | null;
};

const markDone = async (form: ConsentFormDocument): Promise<void> => {
  await ConsentForm.updateOne(
    {_id: form._id},
    {$set: {"versionEvent.completedAt": new Date(), "versionEvent.status": "done"}}
  );
};

const refreshClaim = async (form: ConsentFormDocument): Promise<void> => {
  await ConsentForm.updateOne({_id: form._id}, {$set: {"versionEvent.claimedAt": new Date()}});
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

const findPreviousForm = async (form: ConsentFormDocument): Promise<ConsentFormDocument | null> =>
  (await ConsentForm.findOne({
    deleted: {$in: [true, false]},
    slug: form.slug,
    version: {$lt: form.version},
  }).sort({version: -1})) as ConsentFormDocument | null;

/** Sends the built-in email and push for one batch. A failing send never stops the others. */
const notifyBatch = async ({
  form,
  notifications,
  users,
}: {
  form: ConsentFormDocument;
  notifications: ConsentNotificationsOptions;
  users: ConsentAudienceUser[];
}): Promise<void> => {
  const {sendMail, sendPushToUser, buildMessage} = notifications;
  if (!sendMail && !sendPushToUser) {
    return;
  }
  const message = buildMessage ? buildMessage(form) : DEFAULT_MESSAGE;
  for (const user of users) {
    if (sendMail && user.email) {
      try {
        await sendMail({subject: message.subject, text: message.text, to: user.email});
      } catch (error) {
        logger.error("Consent version email failed", {
          error: errorMessage(error),
          userId: user.userId,
        });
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
      } catch (error) {
        logger.error("Consent version push failed", {
          error: errorMessage(error),
          userId: user.userId,
        });
      }
    }
  }
};

const dispatchEvent = async (
  form: ConsentFormDocument,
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

  // Look one batch ahead so the last batch can be flagged.
  const audience = listConsentAudience({
    batchSize: audienceBatchSize,
    form,
    resolveConsentForms,
    userModel,
  });
  let current = await audience.next();
  let index = 0;
  let sawBatch = false;
  while (!current.done || !sawBatch) {
    const next = current.done ? current : await audience.next();
    const users = current.done ? [] : current.value;
    const isLast = Boolean(next.done);
    sawBatch = true;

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
          error: errorMessage(error),
          eventId,
        });
      }
    }
    if (notify && notifications) {
      await notifyBatch({form, notifications, users});
    }
    await refreshClaim(form);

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
    const form = await claimNextEvent();
    if (!form) {
      return result;
    }
    const formId = form._id.toString();
    try {
      if (await isSuperseded(form)) {
        await markDone(form);
        result.skipped.push(formId);
        continue;
      }
      await dispatchEvent(form, options);
      await markDone(form);
      result.dispatched.push(formId);
    } catch (error) {
      // Leave the event processing; it is reclaimed once its heartbeat goes stale.
      logger.error("Consent version dispatch failed", {error: errorMessage(error), formId});
      return result;
    }
  }
};
