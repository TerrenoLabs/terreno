import {
  type ConsentAppOptions,
  type ConsentNotificationsOptions,
  type ConsentVersionPublishedEvent,
  logger,
} from "@terreno/api";

/**
 * Called for every new consent version, so it must check `event.notify` before contacting
 * users. It logs only the slug, version, batch index, and user count (never emails), and
 * batches can repeat after a crash: use `event.eventId` to dedupe anything with side effects.
 */
export const consentVersionPublished = (event: ConsentVersionPublishedEvent): void => {
  if (!event.notify) {
    return;
  }
  logger.info(
    `Consent ${event.form.slug} v${event.form.version} batch ${event.batch.index}: ${event.users.length} users`
  );
};

/** The ConsentApp options that notify users when an admin publishes with "Notify affected users". */
export const createConsentNotificationsConfig = (
  senders: Pick<ConsentNotificationsOptions, "sendMail" | "sendPushToUser">
): Pick<ConsentAppOptions, "notifications" | "onConsentVersionPublished"> => {
  return {
    notifications: {sendMail: senders.sendMail, sendPushToUser: senders.sendPushToUser},
    onConsentVersionPublished: consentVersionPublished,
  };
};
