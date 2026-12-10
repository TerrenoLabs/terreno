# Notify users of consent changes

Tell users when a consent form they answered gets a new version. Concepts:
[Consent forms](../explanation/consent-forms.md).

## 1. Publish with "Notify affected users"

In the admin, open the consent form, press **Publish**, check **Notify affected users**, and
confirm. A definition passed to `syncConsents` can set `notify: true` for the version it
creates in that run. Nothing is sent unless `notify` is true.

## 2. Use the built-in email and push

Pass senders shaped like `getCommsService().sendMail` and `.sendPushToUser`:

```typescript
import {getCommsService} from "@terreno/comms";

new ConsentApp({
  notifications: {
    sendMail: (message, options) => getCommsService().sendMail(message, options),
    sendPushToUser: (message) => getCommsService().sendPushToUser(message),
  },
  resolveConsentForms: (user, forms) => (user.admin ? [] : forms),
});
```

The second argument is `{userId}`. Forward it: Comms uses it to apply the user's mail
preferences (`beforeSend`), so a user who turned mail off is not emailed.

The default copy is "A consent form was updated" (email) and "Consent form updated" (push). It
never names the form, because a title can reveal treatment. Override it with
`notifications.buildMessage(form)`.

## 3. Use your own system with the hook

`onConsentVersionPublished` runs for **every** new version, once per audience batch. Check
`event.notify` before contacting anyone:

```typescript
import {logger, type ConsentVersionPublishedEvent} from "@terreno/api";

const onConsentVersionPublished = async (event: ConsentVersionPublishedEvent): Promise<void> => {
  if (!event.notify) {
    return;
  }
  logger.info(`Consent ${event.form.slug} v${event.form.version} batch ${event.batch.index}`);
  for (const user of event.users) {
    await myPushSystem.send({userId: user.userId, title: "Consent form updated"});
  }
};
```

The example backend does this in `example-backend/src/consentNotifications.ts`.

## Batches can repeat

Dispatch runs in the API process with no retry. If the process dies mid-run, the event is
reclaimed 15 minutes after its last heartbeat and every batch runs again, so a user can get a
message twice. `event.eventId` (`<formId>:<version>`) is stable across reclaims: dedupe on it.

## Cloud Run and other request-only CPU

Background dispatch and the sweep timer stall between requests. Set `dispatchIntervalMs: 0`
and call `dispatchPendingConsentVersions()` from Cloud Scheduler.

## Large user bases

The audience is resolved with `resolveConsentForms` once per user, so a large user base makes
dispatch slow. It runs in the background in batches of `audienceBatchSize` (default 500), and
nothing waits on it.
