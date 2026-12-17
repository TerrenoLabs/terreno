import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {
  ConsentApp,
  ConsentForm,
  ConsentResponse,
  generateTokens,
  logger,
  TerrenoApp,
} from "@terreno/api";
import {waitUntil} from "@terreno/test";
import supertest from "supertest";
import {createConsentNotificationsConfig} from "./consentNotifications";
import {User} from "./models/user";
import type {UserDocument} from "./types/models/userTypes";

interface RecordedMail {
  to: string;
  subject: string;
  text: string;
}

interface RecordedPush {
  userId: string;
  title: string;
  body: string;
}

const SLUG = "example-notify-terms";

const createUser = async (email: string, admin: boolean): Promise<UserDocument> => {
  return User.register(
    {admin, email, name: email} as never,
    "password12345"
  ) as unknown as Promise<UserDocument>;
};

describe("example consent notifications", () => {
  let mails: RecordedMail[];
  let pushes: RecordedPush[];
  let app: ReturnType<TerrenoApp["build"]>;
  let adminToken: string;
  let member: UserDocument;
  let admin: UserDocument;
  let formV1Id: string;

  beforeEach(async () => {
    process.env.TOKEN_SECRET = process.env.TOKEN_SECRET || "test-secret";
    process.env.TOKEN_ISSUER = process.env.TOKEN_ISSUER || "example-backend-test";
    mails = [];
    pushes = [];
    const config = createConsentNotificationsConfig({
      sendMail: async (message: RecordedMail): Promise<void> => {
        mails.push(message);
      },
      sendPushToUser: async (message: RecordedPush): Promise<void> => {
        pushes.push(message);
      },
    });
    admin = await createUser(`consent-admin-${crypto.randomUUID()}@example.com`, true);
    member = await createUser(`consent-member-${crypto.randomUUID()}@example.com`, false);
    adminToken = (await generateTokens(admin)).token as string;

    const formV1 = await ConsentForm.create({
      active: true,
      content: new Map([["en", "# Terms v1"]]),
      order: 1,
      slug: SLUG,
      title: "Example Terms",
      type: "terms",
      version: 1,
    });
    formV1Id = String(formV1._id);
    await ConsentResponse.create({
      agreed: true,
      agreedAt: new Date(),
      consentFormId: formV1._id,
      locale: "en",
      userId: member._id,
    });

    app = new TerrenoApp({skipListen: true, userModel: User as never})
      .register(
        new ConsentApp({
          // Matches server.ts: admins are not in the audience.
          resolveConsentForms: (user, forms) => (user.admin ? [] : forms),
          supportedLocales: ["en"],
          ...config,
        })
      )
      .build();
  });

  it("mails and pushes the user who agreed v1 when an admin publishes with notify", async () => {
    await supertest(app)
      .post(`/consent-forms/${formV1Id}/publish`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({notify: true})
      .expect(200);

    await waitUntil(() => mails.length >= 1 && pushes.length >= 1, {
      label: "notification sends",
      timeoutMs: 4000,
    });

    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toBe(member.email as string);
    expect(mails[0]?.subject).toBe("A consent form was updated");
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.userId).toBe(String(member._id));
    // The admin is excluded by the resolver.
    expect(mails.some((mail) => mail.to === admin.email)).toBe(false);
    expect(pushes.some((push) => push.userId === String(admin._id))).toBe(false);
  });

  it("sends nothing and logs nothing from the hook when publishing without notify", async () => {
    const infoSpy = spyOn(logger, "info");
    await supertest(app)
      .post(`/consent-forms/${formV1Id}/publish`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({})
      .expect(200);

    await waitUntil(
      async () => (await ConsentForm.countDocuments({slug: SLUG, version: 2})) === 1,
      {label: "v2 exists"}
    );
    // Let the post-response dispatch finish.
    await waitUntil(
      async () => {
        const v2 = await ConsentForm.findExactlyOne({slug: SLUG, version: 2});
        return (
          (v2 as unknown as {versionEvent?: {status?: string}}).versionEvent?.status === "done"
        );
      },
      {label: "version event done", timeoutMs: 4000}
    );

    expect(mails).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    const hookLogs = infoSpy.mock.calls.filter((call) => String(call[0]).includes(SLUG));
    expect(hookLogs).toHaveLength(0);
    infoSpy.mockRestore();
  });
});
