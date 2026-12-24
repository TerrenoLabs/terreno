import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {DateTime} from "luxon";
import type {ConsentAudienceUser} from "./consentAudience";
import {dispatchPendingConsentVersions} from "./consentVersionDispatch";
import {logger} from "./logger";
import {ConsentForm} from "./models/consentForm";
import {ConsentResponse} from "./models/consentResponse";
import {authUserModel, setupDb, UserModel} from "./tests";
import type {ConsentFormDocument} from "./types/consentForm";

interface RecordedEvent {
  eventId: string;
  form: ConsentFormDocument;
  previousForm: ConsentFormDocument | null;
  notify: boolean;
  users: ConsentAudienceUser[];
  batch: {index: number; isLast: boolean};
}

const TITLE = "Psychotherapy Consent";
const SLUG = "psychotherapy-consent";

describe("dispatchPendingConsentVersions", () => {
  let formV1: ConsentFormDocument;
  let userIds: string[];
  let events: RecordedEvent[];
  let mails: Array<Record<string, unknown>>;
  let pushes: Array<Record<string, unknown>>;

  const hook = async (event: RecordedEvent): Promise<void> => {
    events.push(event);
  };
  const sendMail = async (message: Record<string, unknown>): Promise<void> => {
    mails.push(message);
  };
  const sendPushToUser = async (message: Record<string, unknown>): Promise<void> => {
    pushes.push(message);
  };

  const createVersion = (
    version: number,
    overrides: Record<string, unknown> = {}
  ): Promise<ConsentFormDocument> =>
    ConsentForm.create({
      active: false,
      content: new Map([["en", `# ${TITLE} v${version}`]]),
      order: 1,
      slug: SLUG,
      title: TITLE,
      type: "agreement",
      version,
      ...overrides,
    }) as unknown as Promise<ConsentFormDocument>;

  const createUsers = async (
    count: number,
    overrides: Array<Record<string, unknown>> = []
  ): Promise<void> => {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) {
      const user = await UserModel.create({
        email: `dispatch${index}@example.com`,
        name: `Dispatch ${index}`,
        ...overrides[index],
      });
      ids.push(user._id.toString());
    }
    userIds = ids;
  };

  const pendingV2 = (notify = false, extra: Record<string, unknown> = {}) =>
    createVersion(2, {active: true, versionEvent: {notify, status: "pending"}, ...extra});

  const run = (overrides: Record<string, unknown> = {}) =>
    dispatchPendingConsentVersions({
      onConsentVersionPublished: hook,
      userModel: authUserModel,
      ...overrides,
    } as Parameters<typeof dispatchPendingConsentVersions>[0]);

  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      UserModel.deleteMany({}),
      ConsentForm.deleteMany({}),
      ConsentResponse.deleteMany({}),
    ]);
    events = [];
    mails = [];
    pushes = [];
    formV1 = await createVersion(1);
  });

  it("calls the hook once per audience batch and marks the event done", async () => {
    await createUsers(3);
    const v2 = await pendingV2();

    const result = await run({audienceBatchSize: 2});

    expect(result.dispatched).toEqual([v2._id.toString()]);
    expect(events).toHaveLength(2);
    expect(events[0].batch).toEqual({index: 0, isLast: false});
    expect(events[0].users).toHaveLength(2);
    expect(events[1].batch).toEqual({index: 1, isLast: true});
    expect(events[1].users).toHaveLength(1);
    expect(events[0].previousForm?._id.toString()).toBe(formV1._id.toString());
    expect(events[0].form._id.toString()).toBe(v2._id.toString());
    const stored = await ConsentForm.findById(v2._id);
    expect(stored?.versionEvent?.status).toBe("done");
    expect(stored?.versionEvent?.completedAt).toBeTruthy();
  });

  it("calls the hook once with no users when nobody owes the form", async () => {
    await pendingV2();

    await run();

    expect(events).toHaveLength(1);
    expect(events[0].users).toEqual([]);
    expect(events[0].batch.isLast).toBe(true);
  });

  it("uses the same eventId on every batch", async () => {
    await createUsers(3);
    const v2 = await pendingV2();

    await run({audienceBatchSize: 1});

    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(event.eventId).toBe(`${v2._id.toString()}:2`);
    }
  });

  it("passes previousForm null for version 1 and carries notify", async () => {
    await ConsentForm.deleteMany({});
    await createVersion(1, {active: true, versionEvent: {notify: true, status: "pending"}});

    await run();

    expect(events[0].previousForm).toBeNull();
    expect(events[0].notify).toBe(true);
  });

  it("calls the hook but neither sender when notify is false", async () => {
    await createUsers(2);
    await pendingV2(false);

    await run({notifications: {sendMail, sendPushToUser}});

    expect(events).toHaveLength(1);
    expect(mails).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it("sends generic email and push when notify is true, never naming the form", async () => {
    await createUsers(2, [{}, {email: undefined}]);
    const v2 = await pendingV2(true);

    await run({notifications: {sendMail, sendPushToUser}});

    expect(mails).toHaveLength(1);
    expect(mails[0]).toEqual({
      subject: "A consent form was updated",
      text: "We've updated a consent form. Open the app to review what changed.",
      to: "dispatch0@example.com",
    });
    expect(pushes).toHaveLength(2);
    for (const push of pushes) {
      expect(push.title).toBe("Consent form updated");
      expect(push.body).toBe("Open the app to review what changed.");
      expect(push.data).toEqual({consentFormId: v2._id.toString(), version: 2});
    }
    expect(pushes.map((push) => push.userId).sort()).toEqual([...userIds].sort());
    const everything = JSON.stringify([mails, pushes]);
    expect(everything).not.toContain(TITLE);
    expect(everything).not.toContain(SLUG);
  });

  it("uses buildMessage copy when provided", async () => {
    await createUsers(1);
    await pendingV2(true);

    await run({
      notifications: {
        buildMessage: () => ({
          pushBody: "custom push body",
          pushTitle: "custom push title",
          subject: "custom subject",
          text: "custom text",
        }),
        sendMail,
        sendPushToUser,
      },
    });

    expect(mails[0]).toEqual({
      subject: "custom subject",
      text: "custom text",
      to: "dispatch0@example.com",
    });
    expect(pushes[0].title).toBe("custom push title");
    expect(pushes[0].body).toBe("custom push body");
  });

  it("keeps sending when one mail fails and logs the user id without the email", async () => {
    await createUsers(2);
    await pendingV2(true);
    const errorSpy = spyOn(logger, "error");
    let calls = 0;
    const flakyMail = async (message: Record<string, unknown>): Promise<void> => {
      calls++;
      if (calls === 1) {
        throw new Error("smtp down");
      }
      mails.push(message);
    };

    await run({notifications: {sendMail: flakyMail, sendPushToUser}});

    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("dispatch1@example.com");
    expect(pushes).toHaveLength(2);
    expect(errorSpy).toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain(userIds[0]);
    expect(logged).not.toContain("dispatch0@example.com");
    errorSpy.mockRestore();
  });

  it("does not fail the event when the hook throws on batch 0 and still runs batch 1", async () => {
    await createUsers(2);
    const v2 = await pendingV2();
    const errorSpy = spyOn(logger, "error");
    const indexes: number[] = [];

    await run({
      audienceBatchSize: 1,
      onConsentVersionPublished: async (event: RecordedEvent) => {
        indexes.push(event.batch.index);
        if (event.batch.index === 0) {
          throw new Error("hook boom");
        }
      },
    });

    expect(indexes).toEqual([0, 1]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
    const stored = await ConsentForm.findById(v2._id);
    expect(stored?.versionEvent?.status).toBe("done");
  });

  it("only calls the hook when notifications is unset, even with notify true", async () => {
    await createUsers(1);
    await pendingV2(true);

    await run();

    expect(events).toHaveLength(1);
    expect(mails).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it("skips a version superseded by a newer active one and dispatches the newer", async () => {
    await createUsers(1);
    const v2 = await createVersion(2, {versionEvent: {notify: false, status: "pending"}});
    const v3 = await createVersion(3, {
      active: true,
      versionEvent: {notify: false, status: "pending"},
    });

    const result = await run();

    expect(result.skipped).toEqual([v2._id.toString()]);
    expect(result.dispatched).toEqual([v3._id.toString()]);
    expect(events.every((event) => event.form._id.toString() === v3._id.toString())).toBe(true);
    const storedV2 = await ConsentForm.findById(v2._id);
    expect(storedV2?.versionEvent?.status).toBe("done");
    expect(storedV2?.versionEvent?.completedAt).toBeTruthy();
  });

  it("never runs the same event twice for concurrent dispatchers", async () => {
    await createUsers(3);
    await pendingV2();

    await Promise.all([run({audienceBatchSize: 2}), run({audienceBatchSize: 2})]);

    expect(events).toHaveLength(2);
  });

  it("reclaims a processing event claimed 20 minutes ago", async () => {
    await createUsers(1);
    const claimedAt = DateTime.now().minus({minutes: 20}).toJSDate();
    const v2 = await createVersion(2, {
      active: true,
      versionEvent: {claimedAt, notify: false, status: "processing"},
    });

    const result = await run();

    expect(result.dispatched).toEqual([v2._id.toString()]);
    expect(events).toHaveLength(1);
  });

  it("leaves a processing event claimed 5 minutes ago alone", async () => {
    await createUsers(1);
    const claimedAt = DateTime.now().minus({minutes: 5}).toJSDate();
    await createVersion(2, {
      active: true,
      versionEvent: {claimedAt, notify: false, status: "processing"},
    });

    const result = await run();

    expect(result.dispatched).toEqual([]);
    expect(events).toHaveLength(0);
  });

  it("refreshes claimedAt after every batch", async () => {
    await createUsers(3);
    const v2 = await pendingV2();
    const seen: Array<Date | undefined> = [];
    const spyHook = async (event: RecordedEvent): Promise<void> => {
      const stored = await ConsentForm.findById(v2._id);
      seen.push(stored?.versionEvent?.claimedAt);
      events.push(event);
    };

    await run({audienceBatchSize: 1, onConsentVersionPublished: spyHook});

    expect(seen).toHaveLength(3);
    expect(seen[0]).toBeTruthy();
    const times = seen.map((value) => value?.getTime() ?? 0);
    expect(times[1]).toBeGreaterThanOrEqual(times[0]);
    const after = await ConsentForm.findById(v2._id);
    expect(after?.versionEvent?.claimedAt?.getTime() ?? 0).toBeGreaterThanOrEqual(times[2]);
  });

  it("ignores documents that have no versionEvent", async () => {
    await createUsers(1);
    await createVersion(2, {active: true});

    const result = await run();

    expect(result).toEqual({dispatched: [], skipped: []});
    expect(events).toHaveLength(0);
  });

  it("honors resolveConsentForms when picking the audience", async () => {
    await createUsers(2, [{}, {admin: true}]);
    await pendingV2();

    await run({
      resolveConsentForms: (user: {admin?: boolean}, forms: unknown[]) => (user.admin ? [] : forms),
    });

    expect(events[0].users.map((user) => user.userId)).toEqual([userIds[0]]);
  });
  it("resumes a reclaimed event after the last batch it finished", async () => {
    await createUsers(3);
    const v2 = await pendingV2();
    const losesClaimAfterSecondBatch = async (event: RecordedEvent): Promise<void> => {
      events.push(event);
      if (events.length === 2) {
        await ConsentForm.updateOne(
          {_id: v2._id},
          {$set: {"versionEvent.claimToken": "another-worker"}}
        );
      }
    };
    await run({audienceBatchSize: 1, onConsentVersionPublished: losesClaimAfterSecondBatch});
    expect(events.map((event) => event.batch.index)).toEqual([0, 1]);
    const interrupted = await ConsentForm.findById(v2._id);
    expect(interrupted?.versionEvent?.afterUserId).toBe(userIds[0]);
    expect(interrupted?.versionEvent?.nextBatchIndex).toBe(1);

    await ConsentForm.updateOne(
      {_id: v2._id},
      {$set: {"versionEvent.claimedAt": DateTime.now().minus({minutes: 20}).toJSDate()}}
    );
    events = [];
    const result = await run({audienceBatchSize: 1});

    expect(result.dispatched).toEqual([v2._id.toString()]);
    expect(events.map((event) => event.batch.index)).toEqual([1, 2]);
    expect(events.map((event) => event.users.map((user) => user.userId))).toEqual([
      [userIds[1]],
      [userIds[2]],
    ]);
    expect(events[1].batch.isLast).toBe(true);
  });

  describe("review regressions", () => {
    it("never logs recipient, consent or credential text from failing callbacks", async () => {
      await createUsers(1);
      await pendingV2(true);
      const errorSpy = spyOn(logger, "error");
      const leaky = async (): Promise<void> => {
        throw new Error("to=dispatch0@example.com consent=psychotherapy apikey=sk-SECRET-123");
      };

      await run({
        notifications: {sendMail: leaky, sendPushToUser: leaky},
        onConsentVersionPublished: leaky,
      });

      const logged = JSON.stringify(errorSpy.mock.calls);
      errorSpy.mockRestore();
      expect(logged).not.toContain("dispatch0@example.com");
      expect(logged).not.toContain("sk-SECRET-123");
      expect(logged).not.toContain("psychotherapy");
    });

    it("picks the highest earlier version as previousForm", async () => {
      await createVersion(2);
      await createVersion(3, {active: true, versionEvent: {notify: false, status: "pending"}});

      await run();

      expect(events[0].previousForm?.version).toBe(2);
    });

    it("closes a queued form that was deactivated before the sweep without announcing it", async () => {
      await createUsers(1);
      const v2 = await pendingV2();
      await ConsentForm.updateOne({_id: v2._id}, {active: false});

      const result = await run();

      expect(result.skipped).toEqual([v2._id.toString()]);
      expect(events).toHaveLength(0);
      expect((await ConsentForm.findById(v2._id))?.versionEvent?.status).toBe("done");
    });

    it("closes a queued form that was soft-deleted before the sweep without announcing it", async () => {
      await createUsers(1);
      const v2 = await pendingV2();
      await ConsentForm.collection.updateOne({_id: v2._id}, {$set: {deleted: true}});

      const result = await run();

      expect(result.skipped).toEqual([v2._id.toString()]);
      expect(events).toHaveLength(0);
    });

    it("stops sending when the form is withdrawn between batches", async () => {
      await createUsers(3);
      const v2 = await pendingV2(true);
      const indexes: number[] = [];

      await run({
        audienceBatchSize: 1,
        notifications: {sendMail},
        onConsentVersionPublished: async (event: RecordedEvent) => {
          indexes.push(event.batch.index);
          await ConsentForm.updateOne({_id: v2._id}, {active: false});
        },
      });

      expect(indexes).toEqual([0]);
      expect(mails).toHaveLength(0);
      expect((await ConsentForm.findById(v2._id))?.versionEvent?.status).toBe("done");
    });

    it("stops sending when a newer active version appears while the hook runs", async () => {
      await createUsers(3);
      const v2 = await pendingV2(true);
      const indexes: number[] = [];

      await run({
        audienceBatchSize: 1,
        notifications: {sendMail},
        onConsentVersionPublished: async (event: RecordedEvent) => {
          indexes.push(event.batch.index);
          // The older version stays active, as it does when an admin creates an active form.
          await createVersion(3, {active: true});
        },
      });

      expect(indexes).toEqual([0]);
      expect(mails).toHaveLength(0);
      expect((await ConsentForm.findById(v2._id))?.versionEvent?.status).toBe("done");
    });

    it("names the recipient to sendMail so preference checks can apply", async () => {
      await createUsers(1);
      await pendingV2(true);
      const options: Array<{userId: string} | undefined> = [];

      await run({
        notifications: {
          sendMail: async (_message: unknown, mailOptions?: {userId: string}) => {
            options.push(mailOptions);
          },
        },
      });

      expect(options).toEqual([{userId: userIds[0]}]);
    });

    it("keeps a live claim fresh while a slow hook outlasts the stale cutoff", async () => {
      await createUsers(1);
      const v2 = await pendingV2();
      const staleClaim = DateTime.now().minus({minutes: 20}).toJSDate();

      await run({
        heartbeatIntervalMs: 20,
        onConsentVersionPublished: async () => {
          // Simulates a callback that has run past the 15 minute cutoff.
          await ConsentForm.updateOne(
            {_id: v2._id},
            {$set: {"versionEvent.claimedAt": staleClaim}}
          );
          await new Promise((resolve) => setTimeout(resolve, 200));
          const reclaimed = await ConsentForm.collection.findOne({
            _id: v2._id,
            "versionEvent.claimedAt": {$lt: DateTime.now().minus({minutes: 15}).toJSDate()},
          });
          expect(reclaimed).toBeNull();
        },
      });

      expect((await ConsentForm.findById(v2._id))?.versionEvent?.status).toBe("done");
    });

    it("stops and leaves the event to its new owner when the claim is reclaimed mid-run", async () => {
      await createUsers(3);
      const v2 = await pendingV2();
      const indexes: number[] = [];

      await run({
        audienceBatchSize: 1,
        onConsentVersionPublished: async (event: RecordedEvent) => {
          indexes.push(event.batch.index);
          await ConsentForm.updateOne(
            {_id: v2._id},
            {$set: {"versionEvent.claimToken": "another-worker"}}
          );
        },
      });

      expect(indexes).toEqual([0]);
      const stored = await ConsentForm.findById(v2._id);
      expect(stored?.versionEvent?.status).toBe("processing");
      expect(stored?.versionEvent?.claimToken).toBe("another-worker");
    });

    it("gives the resolver a hydrated user with an id and the full ordered active list", async () => {
      await createUsers(1);
      await createVersion(1, {active: true, order: 0, slug: "other-form"});
      const v2 = await pendingV2(false, {order: 2});
      const seen: Array<{hasId: boolean; slugs: string[]}> = [];

      await run({
        resolveConsentForms: async (user: {id?: string}, forms: ConsentFormDocument[]) => {
          seen.push({hasId: Boolean(user.id), slugs: forms.map((form) => form.slug)});
          return forms;
        },
      });

      expect(seen[0]).toEqual({hasId: true, slugs: ["other-form", SLUG]});
      expect(events[0].form._id.toString()).toBe(v2._id.toString());
      expect(events[0].users).toHaveLength(1);
    });

    it("excludes users whose resolver picks a different active form", async () => {
      await createUsers(1);
      await createVersion(1, {active: true, order: 0, slug: "other-form"});
      await pendingV2(false, {order: 2});

      await run({
        resolveConsentForms: async (_user: unknown, forms: ConsentFormDocument[]) =>
          forms.slice(0, 1),
      });

      expect(events[0].users).toEqual([]);
    });

    it("keeps users whose only answer is for another version of this document", async () => {
      await createUsers(3);
      const v2 = await pendingV2();
      const answer = (userId: string, snapshot?: number) =>
        ConsentResponse.create({
          agreed: true,
          agreedAt: new Date("2026-02-01T00:00:00.000Z"),
          consentFormId: v2._id,
          locale: "en",
          userId,
          ...(snapshot === undefined ? {} : {formVersionSnapshot: snapshot}),
        });
      await answer(userIds[0], 1);
      await answer(userIds[1]);
      await answer(userIds[2], 2);

      await run();

      expect(events[0].users.map((user) => user.userId).sort()).toEqual(
        [userIds[0], userIds[1]].sort()
      );
    });
  });
});
