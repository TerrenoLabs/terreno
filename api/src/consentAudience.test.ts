import {beforeEach, describe, expect, it} from "bun:test";
import type {ConsentAudienceUser} from "./consentAudience";
import {listConsentAudience} from "./consentAudience";
import {ConsentForm} from "./models/consentForm";
import {ConsentResponse} from "./models/consentResponse";
import {authUserModel, setupDb, UserModel} from "./tests";
import type {ConsentFormDocument} from "./types/consentForm";

const collect = async (
  generator: AsyncGenerator<ConsentAudienceUser[]>
): Promise<ConsentAudienceUser[][]> => {
  const batches: ConsentAudienceUser[][] = [];
  for await (const batch of generator) {
    batches.push(batch);
  }
  return batches;
};

describe("listConsentAudience", () => {
  let formV1: ConsentFormDocument;
  let formV2: ConsentFormDocument;
  let userIds: string[];

  const createForm = (version: number): Promise<ConsentFormDocument> =>
    ConsentForm.create({
      active: version === 2,
      content: new Map([["en", `# Treatment v${version}`]]),
      order: 1,
      slug: "treatment",
      title: "Treatment consent",
      type: "agreement",
      version,
    }) as unknown as Promise<ConsentFormDocument>;

  const respond = (
    userId: string,
    form: ConsentFormDocument,
    overrides: Partial<Record<string, unknown>> = {}
  ): Promise<unknown> =>
    ConsentResponse.create({
      agreed: true,
      agreedAt: new Date("2026-02-01T00:00:00.000Z"),
      consentFormId: form._id,
      formVersionSnapshot: form.version,
      locale: "en",
      userId,
      ...overrides,
    });

  const createUsers = async (
    count: number,
    overrides: Array<Record<string, unknown>> = []
  ): Promise<void> => {
    const ids: string[] = [];
    // Sequential so _id order matches creation order.
    for (let index = 0; index < count; index++) {
      const user = await UserModel.create({
        email: `audience${index}@example.com`,
        name: `Audience ${index}`,
        ...overrides[index],
      });
      ids.push(user._id.toString());
    }
    userIds = ids;
  };

  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      UserModel.deleteMany({}),
      ConsentForm.deleteMany({}),
      ConsentResponse.deleteMany({}),
    ]);
    formV1 = await createForm(1);
    formV2 = await createForm(2);
  });

  it("yields one batch with every user when there is no resolver", async () => {
    await createUsers(3);

    const batches = await collect(listConsentAudience({form: formV2, userModel: authUserModel}));

    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
    expect(batches[0].map((user) => user.userId)).toEqual(userIds);
    for (const user of batches[0]) {
      expect(user.lastRespondedVersion).toBeNull();
      expect(user.lastRespondedAt).toBeNull();
    }
    expect(batches[0][0].email).toBe("audience0@example.com");
    expect(batches[0][0].name).toBe("Audience 0");
  });

  it("splits users into batches of batchSize in _id order", async () => {
    await createUsers(3);

    const batches = await collect(
      listConsentAudience({batchSize: 2, form: formV2, userModel: authUserModel})
    );

    expect(batches.map((batch) => batch.length)).toEqual([2, 1]);
    expect(batches.flat().map((user) => user.userId)).toEqual(userIds);
  });

  it("excludes users the resolver filters the form out for", async () => {
    await createUsers(3, [{}, {admin: true}, {}]);

    const batches = await collect(
      listConsentAudience({
        form: formV2,
        resolveConsentForms: (user, forms) => (user.admin ? [] : forms),
        userModel: authUserModel,
      })
    );

    expect(batches.flat().map((user) => user.userId)).toEqual([userIds[0], userIds[2]]);
  });

  it("includes a user who answered an earlier version, tagged with that answer", async () => {
    await createUsers(2);
    await respond(userIds[0], formV1, {agreedAt: new Date("2026-01-10T00:00:00.000Z")});

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users).toHaveLength(2);
    expect(users[0].lastRespondedVersion).toBe(1);
    expect(users[0].lastRespondedAt?.toISOString()).toBe("2026-01-10T00:00:00.000Z");
    expect(users[1].lastRespondedVersion).toBeNull();
  });

  it("counts a declined earlier answer as the last answer", async () => {
    await createUsers(1);
    await respond(userIds[0], formV1, {agreed: false});

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users).toHaveLength(1);
    expect(users[0].lastRespondedVersion).toBe(1);
  });

  it("excludes a user who already answered this version", async () => {
    await createUsers(2);
    await respond(userIds[0], formV2);

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users.map((user) => user.userId)).toEqual([userIds[1]]);
  });

  it("excludes a user who declined this version", async () => {
    await createUsers(1);
    await respond(userIds[0], formV2, {agreed: false});

    const batches = await collect(listConsentAudience({form: formV2, userModel: authUserModel}));

    expect(batches.flat()).toEqual([]);
  });

  it("includes a user with only a provisional signature for this version", async () => {
    await createUsers(1);
    await respond(userIds[0], formV2, {
      provisional: true,
      provisionalNote: "Guardian agreed at intake",
      provisionalSignedBy: userIds[0],
    });

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users).toHaveLength(1);
    expect(users[0].userId).toBe(userIds[0]);
    // A provisional signature is not the user's own answer.
    expect(users[0].lastRespondedVersion).toBeNull();
    expect(users[0].lastRespondedAt).toBeNull();
  });

  it("excludes disabled users", async () => {
    await createUsers(3, [{}, {disabled: true}, {}]);

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users.map((user) => user.userId)).toEqual([userIds[0], userIds[2]]);
  });

  it("excludes soft-deleted users", async () => {
    await createUsers(3);
    // The test User schema has no `deleted` field, so mark the row through the raw collection.
    await UserModel.collection.updateOne(
      {_id: (await UserModel.findById(userIds[1]))?._id},
      {$set: {deleted: true}}
    );

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users.map((user) => user.userId)).toEqual([userIds[0], userIds[2]]);
  });

  it("yields nothing when there are no users", async () => {
    const batches = await collect(listConsentAudience({form: formV2, userModel: authUserModel}));

    expect(batches).toEqual([]);
  });

  it("does not yield an empty trailing batch when users divide evenly", async () => {
    await createUsers(4);

    const batches = await collect(
      listConsentAudience({batchSize: 2, form: formV2, userModel: authUserModel})
    );

    expect(batches.map((batch) => batch.length)).toEqual([2, 2]);
  });

  it("uses the highest-agreedAt own answer across versions of the slug", async () => {
    await createUsers(1);
    await respond(userIds[0], formV1, {agreedAt: new Date("2026-01-10T00:00:00.000Z")});
    const formV15 = await createForm(15);
    await respond(userIds[0], formV15, {agreedAt: new Date("2026-01-20T00:00:00.000Z")});

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users[0].lastRespondedVersion).toBe(15);
    expect(users[0].lastRespondedAt?.toISOString()).toBe("2026-01-20T00:00:00.000Z");
  });

  it("ignores answers to other slugs", async () => {
    await createUsers(1);
    const other = (await ConsentForm.create({
      active: true,
      content: new Map([["en", "# Research"]]),
      order: 2,
      slug: "research",
      title: "Research",
      type: "research",
      version: 1,
    })) as unknown as ConsentFormDocument;
    await respond(userIds[0], other);

    const users = (
      await collect(listConsentAudience({form: formV2, userModel: authUserModel}))
    ).flat();

    expect(users).toHaveLength(1);
    expect(users[0].lastRespondedVersion).toBeNull();
  });
});
