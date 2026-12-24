import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import express from "express";
import {DateTime} from "luxon";
import mongoose, {type HydratedDocument} from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";
import {AuditApp} from "./audit/auditApp";
import {flushAuditRecorderForTests, resetAuditRecorderForTests} from "./audit/record";
import type {UserModel as UserMongooseModel} from "./auth";
import {ConsentApp, type ConsentAppOptions} from "./consentApp";
import {logger} from "./logger";
import {ConsentForm} from "./models/consentForm";
import {ConsentResponse} from "./models/consentResponse";
import {createAccess} from "./rbac/access";
import {terrenoStatements} from "./rbac/statements";
import {TerrenoApp} from "./terrenoApp";
import {authAsUser, setupDb, type User, UserModel} from "./tests";
import {expectDocumentedResponse} from "./tests/openApiResponseSchema";
import type {ConsentFormDocument} from "./types/consentForm";

// Every app built here is stopped after its test, so a periodic sweep never outlives its test
// and claims events that a later test expects to dispatch itself. Timers are off unless asked for.
const builtConsentApps: ConsentApp[] = [];

afterEach(() => {
  for (const consentApp of builtConsentApps.splice(0)) {
    consentApp.stopDispatch();
  }
});

const buildApp = (consentAppOptions: ConsentAppOptions = {}): express.Application => {
  const consentApp = new ConsentApp({dispatchIntervalMs: 0, ...consentAppOptions});
  builtConsentApps.push(consentApp);
  return new TerrenoApp({
    openApiAccess: "public",
    skipListen: true,
    userModel: UserModel as unknown as UserMongooseModel,
  })
    .register(consentApp)
    .build();
};

describe("ConsentApp", () => {
  it("contributes consent form and response admin metadata", () => {
    const contribution = new ConsentApp().adminContribution();

    expect(contribution.models).toHaveLength(2);
    expect(contribution.models?.map((item) => item.routePath)).toEqual([
      "/consent-forms",
      "/consent-responses",
    ]);
    expect(contribution.models?.[0]?.admin.fieldOverrides).toEqual({
      checkboxes: {widget: "checkbox-list"},
      content: {widget: "locale-content"},
      defaultLocale: {widget: "locale-default"},
    });
    // Dispatch state is server-owned, so the generic admin router never shows or writes it.
    expect(contribution.models?.[0]?.admin.excludeFields).toEqual(["versionEvent"]);
    expect(contribution.models?.[0]?.admin.hiddenFields).toEqual(["versionEvent"]);
    expect(contribution.models?.[1]?.admin.adminPermissions).toEqual({
      create: [],
      delete: [],
      update: [],
    });
    expect(contribution.models?.[1]?.populatePaths).toEqual([
      {fields: ["title", "slug", "version", "type"], path: "consentFormId"},
      {fields: ["name", "email"], path: "userId"},
      {fields: ["name", "email"], path: "provisionalSignedBy"},
    ]);
    expect(contribution.models?.[1]?.admin.listFields).toEqual([
      "userId",
      "agreed",
      "provisional",
      "locale",
      "agreedAt",
    ]);
    expect(contribution.models?.[1]?.admin.filters).toContainEqual({
      field: "provisional",
      kind: "boolean",
      label: "Provisional",
    });
  });

  let admin: HydratedDocument<User>;
  let notAdmin: HydratedDocument<User>;
  let adminAgent: TestAgent;
  let userAgent: TestAgent;

  beforeEach(async () => {
    [admin, notAdmin] = await setupDb();
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
    const app = buildApp({auditTrail: true});
    adminAgent = await authAsUser(app, "admin");
    userAgent = await authAsUser(app, "notAdmin");
  });

  afterEach(async () => {
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
  });

  describe("GET /consent-forms (admin CRUD)", () => {
    it("returns empty list when no forms exist", async () => {
      const res = await adminAgent.get("/consent-forms").expect(200);
      expect(res.body.data).toHaveLength(0);
      expect(res.body.requestId).toBe(res.headers["x-request-id"]);
    });

    it("lists consent forms for admins", async () => {
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms\nPlease agree."]]),
        order: 1,
        slug: "terms",
        title: "Terms of Service",
        type: "terms",
        version: 1,
      });

      const res = await adminAgent.get("/consent-forms").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].title).toBe("Terms of Service");
    });

    it("blocks non-admins from listing forms", async () => {
      await userAgent.get("/consent-forms").expect(405);
    });

    it("accepts every sort the admin consent form list sends", async () => {
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "terms-sort",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      // ConsentFormList defaults to -created and sorts by each data column.
      for (const sort of ["-created", "title", "-type", "version", "-active", "order"]) {
        const res = await adminAgent.get(`/consent-forms?limit=20&page=1&sort=${sort}`);
        expect({sort, status: res.status}).toEqual({sort, status: 200});
        expect(res.body.data).toHaveLength(1);
      }
    });

    it("still rejects sorting consent forms by fields that are not sortable", async () => {
      const res = await adminAgent.get("/consent-forms?sort=content").expect(400);
      expect(res.body.code).toBe("sort-field-not-allowed");
    });

    it("creates a consent form as admin", async () => {
      const res = await adminAgent
        .post("/consent-forms")
        .send({
          active: false,
          content: {en: "# Privacy\nWe protect your data."},
          order: 2,
          slug: "privacy",
          title: "Privacy Policy",
          type: "privacy",
          version: 1,
        })
        .expect(201);

      expect(res.body.data.title).toBe("Privacy Policy");
      expect(res.body.data.slug).toBe("privacy");
    });

    it("updates a consent form as admin", async () => {
      const form = await ConsentForm.create({
        active: false,
        content: new Map([["en", "# HIPAA"]]),
        order: 3,
        slug: "hipaa",
        title: "HIPAA Notice",
        type: "hipaa",
        version: 1,
      });

      const res = await adminAgent
        .patch(`/consent-forms/${form._id}`)
        .send({title: "HIPAA Authorization"})
        .expect(200);

      expect(res.body.data.title).toBe("HIPAA Authorization");
    });
  });

  describe("POST /consent-forms/:id/publish", () => {
    it("creates a new version and activates it", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms v1"]]),
        order: 1,
        slug: "terms-publish",
        title: "Terms v1",
        type: "terms",
        version: 1,
      });

      const res = await adminAgent.post(`/consent-forms/${form._id}/publish`).expect(200);

      expect(res.body.data.version).toBe(2);
      expect(res.body.data.active).toBe(true);
      expect(res.body.data.slug).toBe("terms-publish");

      // Old form should be deactivated
      const oldForm = await ConsentForm.findById(form._id);
      expect(oldForm?.active).toBe(false);
    });

    it("increments version number correctly", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Content"]]),
        order: 1,
        slug: "versioned",
        title: "Versioned Form",
        type: "agreement",
        version: 3,
      });

      const res = await adminAgent.post(`/consent-forms/${form._id}/publish`).expect(200);

      expect(res.body.data.version).toBe(4);
    });

    it("requires admin to publish", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "terms-nonadmin",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      await userAgent.post(`/consent-forms/${form._id}/publish`).expect(403);
    });
  });

  describe("GET /consent-responses (admin read-only)", () => {
    it("returns empty list when no responses", async () => {
      const res = await adminAgent.get("/consent-responses").expect(200);
      expect(res.body.data).toHaveLength(0);
    });

    it("lists responses for admins", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "terms-resp",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await adminAgent.get("/consent-responses").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].agreed).toBe(true);
    });

    it("accepts sorting responses by the fields the admin metadata marks sortable", async () => {
      for (const sort of ["-created", "-agreedAt", "agreed", "provisional", "locale"]) {
        const res = await adminAgent.get(`/consent-responses?limit=20&page=1&sort=${sort}`);
        expect({sort, status: res.status}).toEqual({sort, status: 200});
      }
    });

    it("still rejects sorting responses by fields that are not sortable", async () => {
      const res = await adminAgent.get("/consent-responses?sort=signature").expect(400);
      expect(res.body.code).toBe("sort-field-not-allowed");
    });

    it("populates consentFormId and userId on read", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "terms-populated",
        title: "Terms Populated",
        type: "terms",
        version: 1,
      });

      const response = await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await adminAgent.get(`/consent-responses/${response._id}`).expect(200);
      expect(res.body.data.consentFormId.title).toBe("Terms Populated");
      expect(res.body.data.userId.email).toBe(notAdmin.email);
      expect(res.body.data.userId.name).toBe(notAdmin.name);
    });

    it("blocks non-admins from listing responses", async () => {
      await userAgent.get("/consent-responses").expect(405);
    });

    it("blocks create on consent-responses", async () => {
      await adminAgent.post("/consent-responses").send({}).expect(405);
    });
  });

  describe("GET /consents/pending", () => {
    it("returns empty array when no active forms", async () => {
      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(0);
    });

    it("returns active forms the user hasn't responded to", async () => {
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "pending-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].title).toBe("Terms");
    });

    it("excludes forms the user has already responded to at the current version", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "responded-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(0);
    });

    it("includes forms when the user responded to an older version", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms v2"]]),
        order: 1,
        slug: "updated-terms",
        title: "Terms",
        type: "terms",
        version: 2,
      });

      // User responded to version 1
      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
    });

    it("returns forms sorted by order field", async () => {
      await Promise.all([
        ConsentForm.create({
          active: true,
          content: new Map([["en", "# Second"]]),
          order: 2,
          slug: "second-form",
          title: "Second Form",
          type: "privacy",
          version: 1,
        }),
        ConsentForm.create({
          active: true,
          content: new Map([["en", "# First"]]),
          order: 1,
          slug: "first-form",
          title: "First Form",
          type: "terms",
          version: 1,
        }),
      ]);

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0].title).toBe("First Form");
      expect(res.body.data[1].title).toBe("Second Form");
    });

    it("applies resolveConsentForms callback to filter forms", async () => {
      await Promise.all([
        ConsentForm.create({
          active: true,
          content: new Map([["en", "# Privacy"]]),
          order: 1,
          slug: "resolver-privacy",
          title: "Privacy",
          type: "privacy",
          version: 1,
        }),
        ConsentForm.create({
          active: true,
          content: new Map([["en", "# Terms"]]),
          order: 2,
          slug: "resolver-terms",
          title: "Terms",
          type: "terms",
          version: 1,
        }),
      ]);

      // Build app with resolver that only returns privacy forms
      const filteredApp = buildApp({
        resolveConsentForms: (_user, forms) => forms.filter((f) => f.type === "privacy"),
      });
      const filteredAgent = await authAsUser(filteredApp, "notAdmin");

      const res = await filteredAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].type).toBe("privacy");
    });

    it("resolveConsentForms can filter by user admin status", async () => {
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "admin-filter-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      // Build app with resolver that skips admin users
      const filteredApp = buildApp({
        resolveConsentForms: (user, forms) => (user.admin ? [] : forms),
      });
      const filteredAdmin = await authAsUser(filteredApp, "admin");
      const filteredUser = await authAsUser(filteredApp, "notAdmin");

      // Admin sees no forms
      const adminRes = await filteredAdmin.get("/consents/pending").expect(200);
      expect(adminRes.body.data).toHaveLength(0);

      // Regular user sees forms
      const userRes = await filteredUser.get("/consents/pending").expect(200);
      expect(userRes.body.data).toHaveLength(1);
    });

    it("requires authentication", async () => {
      const app = buildApp();
      await supertest(app).get("/consents/pending").expect(401);
    });
  });

  describe("GET /consents/pending previousVersion", () => {
    interface PreviousVersion {
      agreed: boolean;
      checkboxes: Array<{label: string; required: boolean}>;
      content: Record<string, string>;
      defaultLocale: string;
      respondedAt: string;
      version: number;
    }

    const makeForm = async (
      version: number,
      options: {active?: boolean; content?: Record<string, string>; slug?: string} = {}
    ): Promise<ConsentFormDocument> =>
      ConsentForm.create({
        active: options.active ?? false,
        content: new Map(Object.entries(options.content ?? {en: `v${version}`})),
        defaultLocale: "en",
        order: 1,
        slug: options.slug ?? "terms",
        title: "Terms",
        type: "terms",
        version,
      });

    const respond = async (
      form: ConsentFormDocument,
      options: {
        agreed?: boolean;
        agreedAt?: Date;
        contentSnapshot?: string;
        locale?: string;
        provisional?: boolean;
      } = {}
    ): Promise<Date> => {
      const agreedAt = options.agreedAt ?? new Date("2026-03-03T12:00:00Z");
      await ConsentResponse.create({
        agreed: options.agreed ?? true,
        agreedAt,
        consentFormId: form._id,
        contentSnapshot: options.contentSnapshot,
        formVersionSnapshot: form.version,
        locale: options.locale ?? "en",
        userId: notAdmin._id,
        ...(options.provisional
          ? {
              provisional: true,
              provisionalNote: "Signed by phone",
              provisionalSignedBy: admin._id,
            }
          : {}),
      });
      return agreedAt;
    };

    const getPrevious = async (
      agent: TestAgent = userAgent
    ): Promise<PreviousVersion | undefined> => {
      const res = await agent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      return res.body.data[0].previousVersion;
    };

    it("carries the user's last answer to the earlier version", async () => {
      const v1 = await makeForm(1, {content: {en: "A"}});
      await makeForm(2, {active: true, content: {en: "B"}});
      const agreedAt = await respond(v1);

      const previous = await getPrevious();
      expect(previous).toMatchObject({
        agreed: true,
        checkboxes: [],
        content: {en: "A"},
        defaultLocale: "en",
        version: 1,
      });
      expect(previous?.respondedAt).toBe(agreedAt.toISOString());
    });

    it("uses the version the user last answered when versions were skipped", async () => {
      const v1 = await makeForm(1);
      await makeForm(2);
      await makeForm(3, {active: true});
      await respond(v1);

      expect((await getPrevious())?.version).toBe(1);
    });

    it("uses the latest answer even when it was a decline", async () => {
      const v1 = await makeForm(1);
      const v2 = await makeForm(2);
      await makeForm(3, {active: true});
      await respond(v1, {agreedAt: new Date("2026-01-01T00:00:00Z")});
      await respond(v2, {agreed: false, agreedAt: new Date("2026-02-01T00:00:00Z")});

      const previous = await getPrevious();
      expect(previous?.version).toBe(2);
      expect(previous?.agreed).toBe(false);
    });

    it("picks the highest agreedAt even when it was an answer to an older version", async () => {
      const v1 = await makeForm(1);
      const v2 = await makeForm(2);
      await makeForm(3, {active: true});
      await respond(v2, {agreedAt: new Date("2026-01-01T00:00:00Z")});
      await respond(v1, {agreedAt: new Date("2026-01-02T00:00:00Z")});

      expect((await getPrevious())?.version).toBe(1);
    });

    it("keys the snapshot under the served locale, never the device locale", async () => {
      const v1 = await makeForm(1, {content: {en: "A"}});
      await makeForm(2, {active: true, content: {en: "B"}});
      await respond(v1, {contentSnapshot: "A-seen", locale: "en-US"});

      expect((await getPrevious())?.content).toEqual({en: "A-seen"});
    });

    it("replaces only the served locale's text with the snapshot", async () => {
      const v1 = await makeForm(1, {content: {en: "A", es: "A-es"}});
      await makeForm(2, {active: true, content: {en: "B", es: "B-es"}});
      await respond(v1, {contentSnapshot: "A-seen", locale: "es"});

      expect((await getPrevious())?.content).toEqual({en: "A", es: "A-seen"});
    });

    it("ignores provisional signatures", async () => {
      const v1 = await makeForm(1);
      await makeForm(2, {active: true});
      await respond(v1, {provisional: true});

      expect(await getPrevious()).toBeUndefined();
    });

    it("omits previousVersion for a first-time user", async () => {
      await makeForm(1, {active: true});

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect("previousVersion" in res.body.data[0]).toBe(false);
    });

    it("still includes an earlier version that was soft-deleted", async () => {
      const v1 = await makeForm(1, {content: {en: "A"}});
      await makeForm(2, {active: true});
      await respond(v1);
      await ConsentForm.collection.updateOne({_id: v1._id}, {$set: {deleted: true}});

      const previous = await getPrevious();
      expect(previous?.version).toBe(1);
      expect(previous?.content).toEqual({en: "A"});
    });

    it("omits previousVersion when the earlier form document is gone", async () => {
      const v1 = await makeForm(1);
      await makeForm(2, {active: true});
      await respond(v1);
      await ConsentForm.collection.deleteOne({_id: v1._id});

      expect(await getPrevious()).toBeUndefined();
    });

    it("ignores answers to other slugs", async () => {
      const other = await makeForm(1, {slug: "privacy"});
      await makeForm(1, {active: true, slug: "terms"});
      await respond(other);

      expect(await getPrevious()).toBeUndefined();
    });

    it("leaves the key out of every item when showChanges is false", async () => {
      const v1 = await makeForm(1);
      await makeForm(2, {active: true});
      await respond(v1);
      const offAgent = await authAsUser(buildApp({showChanges: false}), "notAdmin");

      const res = await offAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect("previousVersion" in res.body.data[0]).toBe(false);
    });

    it("rejects an unauthenticated request", async () => {
      await supertest(buildApp()).get("/consents/pending").expect(401);
    });

    it("carries the earlier version's checkboxes as label and required only", async () => {
      const v1 = await ConsentForm.create({
        active: false,
        checkboxes: [{label: "I am the guardian", required: true}],
        content: new Map([["en", "A"]]),
        defaultLocale: "en",
        order: 1,
        slug: "terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });
      await makeForm(2, {active: true});
      await respond(v1);

      const previous = await getPrevious();
      expect(previous?.checkboxes).toEqual([{label: "I am the guardian", required: true}]);
    });

    it("prefers an empty audit snapshot over the earlier form's edited content", async () => {
      const v1 = await makeForm(1, {content: {en: "Edited after signing"}});
      await makeForm(2, {active: true});
      await respond(v1, {contentSnapshot: ""});

      const previous = await getPrevious();
      expect(previous?.content.en).toBe("");
    });

    it("documents previousVersion in the OpenAPI response", async () => {
      const app = buildApp();
      const docRes = await supertest(app).get("/openapi.json").expect(200);
      const v1 = await makeForm(1);
      await makeForm(2, {active: true});
      await respond(v1);
      const agent = await authAsUser(app, "notAdmin");

      const res = await agent.get("/consents/pending").expect(200);
      expect(res.body.data[0].previousVersion.version).toBe(1);
      expectDocumentedResponse({
        method: "get",
        path: "/consents/pending",
        response: res,
        spec: docRes.body,
      });
      const items =
        docRes.body.paths["/consents/pending"].get.responses["200"].content["application/json"]
          .schema.properties.data.items;
      expect(Object.keys(items.properties)).toContain("previousVersion");
      const previousSchema = items.properties.previousVersion;
      expect([...previousSchema.required].sort()).toEqual([
        "agreed",
        "checkboxes",
        "content",
        "defaultLocale",
        "respondedAt",
        "version",
      ]);
      expect(previousSchema.properties.checkboxes.items.required).toEqual(["label", "required"]);
      expect(items.required).not.toContain("previousVersion");
    });

    it("never returns the dispatch claim token", async () => {
      const v1 = await makeForm(1);
      const v2 = await makeForm(2, {active: true});
      await ConsentForm.updateOne({_id: v2._id}, {"versionEvent.claimToken": "secret-token"});
      await respond(v1);

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(JSON.stringify(res.body)).not.toContain("secret-token");
      expect(JSON.stringify(res.body)).not.toContain("claimToken");
    });
  });

  describe("POST /consents/respond", () => {
    let form: ConsentFormDocument;

    beforeEach(async () => {
      form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "respond-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });
    });

    it("creates a consent response", async () => {
      const res = await userAgent
        .post("/consents/respond")
        .send({
          agreed: true,
          consentFormId: form._id,
          locale: "en",
        })
        .expect(200);

      expect(res.body.data.agreed).toBe(true);
      expect(res.body.data.locale).toBe("en");
    });

    it("returns 400 when consentFormId is missing", async () => {
      await userAgent.post("/consents/respond").send({agreed: true, locale: "en"}).expect(400);
    });

    it("returns 400 when agreed field is missing", async () => {
      await userAgent
        .post("/consents/respond")
        .send({consentFormId: form._id, locale: "en"})
        .expect(400);
    });

    it("returns 400 when locale is missing", async () => {
      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id})
        .expect(400);
    });

    it("returns 400 when form is not active", async () => {
      const inactiveForm = await ConsentForm.create({
        active: false,
        content: new Map([["en", "# Inactive"]]),
        order: 5,
        slug: "inactive-form",
        title: "Inactive Form",
        type: "custom",
        version: 1,
      });

      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: inactiveForm._id, locale: "en"})
        .expect(400);
    });

    it("validates required checkboxes when agreed is true", async () => {
      const formWithRequired = await ConsentForm.create({
        active: true,
        checkboxes: [{label: "I confirm", required: true}],
        content: new Map([["en", "# Required Checkbox Form"]]),
        order: 6,
        slug: "required-checkbox-form",
        title: "Required Checkbox Form",
        type: "agreement",
        version: 1,
      });

      // Agree without checking the required checkbox
      await userAgent
        .post("/consents/respond")
        .send({
          agreed: true,
          checkboxValues: {"0": false},
          consentFormId: formWithRequired._id,
          locale: "en",
        })
        .expect(400);

      // Agree with the required checkbox checked
      const res = await userAgent
        .post("/consents/respond")
        .send({
          agreed: true,
          checkboxValues: {"0": true},
          consentFormId: formWithRequired._id,
          locale: "en",
        })
        .expect(200);

      expect(res.body.data.agreed).toBe(true);
    });

    it("requires signature when captureSignature is true and agreed is true", async () => {
      const sigForm = await ConsentForm.create({
        active: true,
        captureSignature: true,
        content: new Map([["en", "# Signature Required"]]),
        order: 7,
        slug: "sig-form",
        title: "Signature Form",
        type: "agreement",
        version: 1,
      });

      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: sigForm._id, locale: "en"})
        .expect(400);

      const res = await userAgent
        .post("/consents/respond")
        .send({
          agreed: true,
          consentFormId: sigForm._id,
          locale: "en",
          signature: "data:image/png;base64,abc123",
        })
        .expect(200);

      expect(res.body.data.signature).toBe("data:image/png;base64,abc123");
    });

    it("stores formVersionSnapshot always", async () => {
      const res = await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id, locale: "en"})
        .expect(200);

      expect(res.body.data.formVersionSnapshot).toBe(1);
    });

    it("stores audit trail fields when auditTrail is enabled", async () => {
      const res = await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id, locale: "en"})
        .expect(200);

      expect(res.body.data.contentSnapshot).toBeDefined();
      expect(res.body.data.contentSnapshot).toContain("Terms");
    });

    it("requires authentication", async () => {
      const app = buildApp();
      await supertest(app)
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id, locale: "en"})
        .expect(401);
    });
  });

  describe("GET /consents/my", () => {
    it("returns empty array when user has no consents", async () => {
      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(0);
    });

    it("returns user consent history with populated form data", async () => {
      const form = await ConsentForm.create({
        active: true,
        checkboxes: [{label: "I agree to the terms", required: true}],
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "my-terms",
        title: "Terms of Service",
        type: "terms",
        version: 2,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        checkboxValues: new Map([["0", true]]),
        consentFormId: form._id,
        formVersionSnapshot: 2,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(1);

      const item = res.body.data[0];
      expect(item.agreed).toBe(true);
      expect(item.locale).toBe("en");
      expect(item.formVersionSnapshot).toBe(2);
      expect(item.form).toBeDefined();
      expect(item.form.title).toBe("Terms of Service");
      expect(item.form.slug).toBe("my-terms");
      expect(item.form.type).toBe("terms");
      expect(item.form.version).toBe(2);
      expect(item.form.checkboxes).toHaveLength(1);
      expect(item.form.checkboxes[0].label).toBe("I agree to the terms");
    });

    it("returns responses sorted by agreedAt descending", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "sorted-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });

      const olderDate = new Date("2025-01-01T00:00:00Z");
      const newerDate = new Date("2025-06-01T00:00:00Z");

      await ConsentResponse.create({
        agreed: true,
        agreedAt: olderDate,
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      await ConsentResponse.create({
        agreed: false,
        agreedAt: newerDate,
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0].agreed).toBe(false); // newer first
      expect(res.body.data[1].agreed).toBe(true); // older second
    });

    it("includes audit trail fields when present", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Audit Terms"]]),
        order: 1,
        slug: "audit-my-terms",
        title: "Audit Terms",
        type: "terms",
        version: 1,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        contentSnapshot: "# Audit Terms",
        formVersionSnapshot: 1,
        ipAddress: "192.168.1.1",
        locale: "en",
        userAgent: "Mozilla/5.0 Test Agent",
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(1);

      const item = res.body.data[0];
      expect(item.ipAddress).toBe("192.168.1.1");
      expect(item.userAgent).toBe("Mozilla/5.0 Test Agent");
      expect(item.contentSnapshot).toBe("# Audit Terms");
    });

    it("includes signature when present", async () => {
      const form = await ConsentForm.create({
        active: true,
        captureSignature: true,
        content: new Map([["en", "# Signature Terms"]]),
        order: 1,
        slug: "sig-my-terms",
        title: "Signature Terms",
        type: "agreement",
        version: 1,
      });

      const signedAt = new Date();
      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        signature: "data:image/png;base64,sig123",
        signedAt,
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(1);

      const item = res.body.data[0];
      expect(item.signature).toBe("data:image/png;base64,sig123");
      expect(item.signedAt).toBeDefined();
    });

    it("does not return other users' consents", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Isolation Terms"]]),
        order: 1,
        slug: "isolation-terms",
        title: "Isolation Terms",
        type: "terms",
        version: 1,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: admin._id,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const adminRes = await adminAgent.get("/consents/my").expect(200);
      expect(adminRes.body.data).toHaveLength(1);
      expect(adminRes.body.data[0].form.title).toBe("Isolation Terms");

      const userRes = await userAgent.get("/consents/my").expect(200);
      expect(userRes.body.data).toHaveLength(1);
      expect(userRes.body.data[0].form.title).toBe("Isolation Terms");
    });

    it("requires authentication", async () => {
      const app = buildApp();
      await supertest(app).get("/consents/my").expect(401);
    });
  });

  describe("POST /consent-forms/generate (aiConfig)", () => {
    const aiConfig = {
      generateContent: async ({
        type,
        description,
        locale,
      }: {
        type: string;
        description: string;
        locale: string;
      }) => `Generated ${type} content (${locale}) for: ${description}`,
      translateContent: async ({
        content,
        fromLocale,
        toLocale,
      }: {
        content: string;
        fromLocale: string;
        toLocale: string;
      }) => `[${fromLocale}->${toLocale}] ${content}`,
    };

    it("generates consent form content for admins", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      const res = await aiAdmin
        .post("/consent-forms/generate")
        .send({description: "Privacy policy for a health app", locale: "es", type: "privacy"})
        .expect(200);

      expect(res.body.data.content).toBe(
        "Generated privacy content (es) for: Privacy policy for a health app"
      );
    });

    it("defaults locale to en when not provided", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      const res = await aiAdmin
        .post("/consent-forms/generate")
        .send({description: "Terms", type: "terms"})
        .expect(200);

      expect(res.body.data.content).toContain("(en)");
    });

    it("returns 403 for non-admin users", async () => {
      const aiApp = buildApp({aiConfig});
      const aiUser = await authAsUser(aiApp, "notAdmin");

      await aiUser
        .post("/consent-forms/generate")
        .send({description: "Privacy", type: "privacy"})
        .expect(403);
    });

    it("returns 400 when type is missing", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      await aiAdmin.post("/consent-forms/generate").send({description: "Privacy"}).expect(400);
    });

    it("returns 400 when description is missing", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      await aiAdmin.post("/consent-forms/generate").send({type: "privacy"}).expect(400);
    });

    it("returns 404 when aiConfig is not provided", async () => {
      await adminAgent
        .post("/consent-forms/generate")
        .send({description: "Privacy", type: "privacy"})
        .expect(404);
    });
  });

  describe("POST /consent-forms/translate (aiConfig)", () => {
    const aiConfig = {
      generateContent: async ({
        type,
        description,
        locale,
      }: {
        type: string;
        description: string;
        locale: string;
      }) => `Generated ${type} content (${locale}) for: ${description}`,
      translateContent: async ({
        content,
        fromLocale,
        toLocale,
      }: {
        content: string;
        fromLocale: string;
        toLocale: string;
      }) => `[${fromLocale}->${toLocale}] ${content}`,
    };

    it("translates consent form content for admins", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      const res = await aiAdmin
        .post("/consent-forms/translate")
        .send({content: "Hello world", fromLocale: "en", toLocale: "es"})
        .expect(200);

      expect(res.body.data.content).toBe("[en->es] Hello world");
    });

    it("returns 403 for non-admin users", async () => {
      const aiApp = buildApp({aiConfig});
      const aiUser = await authAsUser(aiApp, "notAdmin");

      await aiUser
        .post("/consent-forms/translate")
        .send({content: "Hello", fromLocale: "en", toLocale: "es"})
        .expect(403);
    });

    it("returns 400 when content is missing", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      await aiAdmin
        .post("/consent-forms/translate")
        .send({fromLocale: "en", toLocale: "es"})
        .expect(400);
    });

    it("returns 400 when fromLocale is missing", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      await aiAdmin
        .post("/consent-forms/translate")
        .send({content: "Hello", toLocale: "es"})
        .expect(400);
    });

    it("returns 400 when toLocale is missing", async () => {
      const aiApp = buildApp({aiConfig});
      const aiAdmin = await authAsUser(aiApp, "admin");

      await aiAdmin
        .post("/consent-forms/translate")
        .send({content: "Hello", fromLocale: "en"})
        .expect(400);
    });

    it("returns 404 when aiConfig is not provided", async () => {
      await adminAgent
        .post("/consent-forms/translate")
        .send({content: "Hello", fromLocale: "en", toLocale: "es"})
        .expect(404);
    });
  });

  describe("GET /consents/audit/:userId", () => {
    it("returns audit history for a user when auditTrail is enabled", async () => {
      const form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Audit Terms"]]),
        order: 1,
        slug: "audit-terms",
        title: "Audit Terms",
        type: "terms",
        version: 1,
      });

      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date(),
        consentFormId: form._id,
        contentSnapshot: "# Audit Terms",
        formVersionSnapshot: 1,
        locale: "en",
        userId: notAdmin._id,
      });

      const res = await adminAgent.get(`/consents/audit/${notAdmin._id}`).expect(200);

      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].agreed).toBe(true);
      expect(res.body.data[0].form.title).toBe("Audit Terms");
    });

    it("returns 403 for non-admin users", async () => {
      await userAgent.get(`/consents/audit/${notAdmin._id}`).expect(403);
    });

    it("returns 404 when auditTrail is disabled", async () => {
      const noAuditApp = buildApp({auditTrail: false});
      const noAuditAdmin = await authAsUser(noAuditApp, "admin");
      await noAuditAdmin.get(`/consents/audit/${notAdmin._id}`).expect(404);
    });
  });

  describe("OpenAPI", () => {
    interface SchemaNode {
      items?: SchemaNode;
      properties?: Record<string, SchemaNode>;
      required?: string[];
      type?: string;
    }

    const responseSchema = (
      paths: Record<string, Record<string, {responses: Record<string, unknown>}>>,
      path: string,
      method: string
    ): SchemaNode | undefined => {
      const response = paths[path]?.[method]?.responses["200"] as
        | {content?: Record<string, {schema: SchemaNode}>}
        | undefined;
      return response?.content?.["application/json"]?.schema;
    };

    it("keeps dispatch ownership out of the spec and server-owned state out of write bodies", async () => {
      const res = await supertest(buildApp()).get("/openapi.json").expect(200);
      expect(JSON.stringify(res.body)).not.toContain("claimToken");

      const forms = res.body.paths["/consent-forms/"];
      const created = forms.post.requestBody.content["application/json"].schema.properties;
      expect(created.versionEvent).toBeUndefined();
      expect(created.slug).toBeDefined();
      const read = forms.post.responses["201"].content["application/json"].schema.properties;
      expect(Object.keys(read.versionEvent.properties).sort()).toEqual([
        "claimedAt",
        "completedAt",
        "notify",
        "status",
      ]);
      const patched =
        res.body.paths["/consent-forms/{id}"].patch.requestBody.content["application/json"].schema
          .properties;
      expect(patched.versionEvent).toBeUndefined();

      const pending = responseSchema(res.body.paths, "/consents/pending", "get");
      expect(pending?.properties?.data?.items?.properties?.versionEvent).toBeUndefined();
    });

    it("never shows dispatch state to a user on the pending route", async () => {
      const app = buildApp();
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# T"]]),
        order: 1,
        slug: "dispatch-state",
        title: "T",
        type: "terms",
        version: 1,
        versionEvent: {claimToken: "secret", status: "done"},
      });
      const agent = await authAsUser(app, "notAdmin");
      const res = await agent.get("/consents/pending").expect(200);
      expect(JSON.stringify(res.body)).not.toContain("secret");
      expect(res.body.data[0].versionEvent).toBeUndefined();
    });

    it("stamps a pending event on admin-created active forms from the cast value", async () => {
      const [model] = new ConsentApp().adminContribution().models ?? [];
      const {beforeCreate} = model.admin;
      expect(await beforeCreate?.({active: "true", slug: "x"})).toEqual({
        active: "true",
        slug: "x",
        versionEvent: {notify: false, status: "pending"},
      });
      expect(await beforeCreate?.({active: "nope", slug: "x"})).toEqual({
        active: "nope",
        slug: "x",
      });
      expect(await beforeCreate?.({slug: "x"})).toEqual({slug: "x"});
    });

    it("documents GET /consents/pending and POST /consents/respond", async () => {
      const res = await supertest(buildApp()).get("/openapi.json").expect(200);
      const paths = res.body.paths;

      const pending = responseSchema(paths, "/consents/pending", "get");
      expect(pending?.required).toEqual(["data"]);
      expect(pending?.properties?.data?.type).toBe("array");
      const formItem = pending?.properties?.data?.items;
      expect(formItem?.properties?.slug?.type).toBe("string");
      expect(formItem?.properties?.version?.type).toBe("number");
      expect(formItem?.properties?.id?.type).toBe("string");

      const respond = paths["/consents/respond"]?.post;
      const body = respond?.requestBody?.content?.["application/json"]?.schema;
      expect(body?.required).toEqual(["agreed", "consentFormId", "locale"]);
      expect(body?.properties?.agreed?.type).toBe("boolean");
      expect(body?.properties?.checkboxValues?.additionalProperties).toEqual({type: "boolean"});
      expect(body?.properties?.signature?.type).toBe("string");
      const respondData = responseSchema(paths, "/consents/respond", "post")?.properties?.data;
      expect(respondData?.properties?.agreed?.type).toBe("boolean");
      expect(respondData?.properties?.consentFormId).toBeDefined();
    });

    it("documents every field the consent routes return", async () => {
      const app = buildApp({auditTrail: true});
      const docRes = await supertest(app).get("/openapi.json").expect(200);
      const paths = docRes.body.paths;
      const form = await ConsentForm.create({
        active: true,
        captureSignature: true,
        content: new Map([["en", "# Terms"]]),
        order: 1,
        slug: "openapi-terms",
        title: "Terms",
        type: "terms",
        version: 1,
      });
      const agent = await authAsUser(app, "notAdmin");

      const pendingRes = await agent.get("/consents/pending").expect(200);
      expectDocumentedResponse({
        method: "get",
        path: "/consents/pending",
        response: pendingRes,
        spec: docRes.body,
      });
      const pendingDocumented = Object.keys(
        responseSchema(paths, "/consents/pending", "get")?.properties?.data?.items?.properties ?? {}
      );
      expect(pendingDocumented).toEqual(
        expect.arrayContaining(Object.keys(pendingRes.body.data[0]).filter((key) => key !== "__v"))
      );

      const respondRes = await agent
        .post("/consents/respond")
        .send({
          agreed: true,
          consentFormId: form._id,
          locale: "en",
          signature: "data:image/png;base64,AA",
        })
        .expect(200);
      expectDocumentedResponse({
        method: "post",
        path: "/consents/respond",
        response: respondRes,
        spec: docRes.body,
      });
      const respondDocumented = Object.keys(
        responseSchema(paths, "/consents/respond", "post")?.properties?.data?.properties ?? {}
      );
      expect(respondDocumented).toEqual(
        expect.arrayContaining(Object.keys(respondRes.body.data).filter((key) => key !== "__v"))
      );
    });
  });

  describe("POST /consent-responses/provisional", () => {
    const createActiveForm = async (
      overrides: Partial<Record<string, unknown>> = {}
    ): Promise<ConsentFormDocument> =>
      ConsentForm.create({
        active: true,
        content: new Map([
          ["en", "# Intake consent"],
          ["es", "# Consentimiento"],
        ]),
        order: 1,
        slug: "intake",
        title: "Intake consent",
        type: "agreement",
        version: 3,
        ...overrides,
      });

    const buildRbacApp = async (): Promise<express.Application> => {
      const access = createAccess({
        connection: mongoose.connection,
        defaultRoles: [
          {
            displayName: "Intake staff",
            name: "intake-staff",
            permissions: {consentResponse: ["signOnBehalf"]},
          },
        ],
        statements: terrenoStatements,
      });
      await access.roles.seedDefaults();
      return buildApp({accessControl: access, auditTrail: true});
    };

    it("lets an admin sign provisionally without accessControl", async () => {
      const form = await createActiveForm();
      const before = Date.now();

      const res = await adminAgent
        .post("/consent-responses/provisional")
        .set("User-Agent", "intake-tablet")
        .send({
          consentFormId: form._id.toString(),
          note: "  Verbal consent from guardian at intake  ",
          userId: notAdmin._id.toString(),
        })
        .expect(200);

      expect(res.body.data.provisional).toBe(true);
      expect(res.body.data.provisionalSignedBy.name).toBe("Admin");
      expect(res.body.data.provisionalSignedBy.email).toBe("admin@example.com");

      const stored = await ConsentResponse.findExactlyOne({_id: res.body.data._id});
      expect(stored.provisional).toBe(true);
      expect(stored.agreed).toBe(true);
      expect(stored.userId.toString()).toBe(notAdmin._id.toString());
      expect(stored.provisionalSignedBy?.toString()).toBe(admin._id.toString());
      expect(stored.provisionalNote).toBe("Verbal consent from guardian at intake");
      expect(stored.agreedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(stored.agreedAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(stored.formVersionSnapshot).toBe(3);
      expect(stored.locale).toBe("en");
      expect(stored.contentSnapshot).toBe("# Intake consent");
      expect(stored.ipAddress).toBeUndefined();
      expect(stored.userAgent).toBeUndefined();
      expect(stored.signature).toBeUndefined();
      expect(stored.signedAt).toBeUndefined();
      expect(stored.provisionalSignerIp).toBeTruthy();
      expect(stored.provisionalSignerUserAgent).toBe("intake-tablet");
    });

    it("stores the requested locale's content snapshot", async () => {
      const form = await createActiveForm();
      const res = await adminAgent
        .post("/consent-responses/provisional")
        .send({
          consentFormId: form._id.toString(),
          locale: "es",
          note: "Phone consent",
          userId: notAdmin._id.toString(),
        })
        .expect(200);
      const stored = await ConsentResponse.findExactlyOne({_id: res.body.data._id});
      expect(stored.locale).toBe("es");
      expect(stored.contentSnapshot).toBe("# Consentimiento");
    });

    it("does not store signer request metadata without auditTrail", async () => {
      const app = buildApp({auditTrail: false});
      const agent = await authAsUser(app, "admin");
      const form = await createActiveForm();
      const res = await agent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: notAdmin._id.toString()})
        .expect(200);
      const stored = await ConsentResponse.findExactlyOne({_id: res.body.data._id});
      expect(stored.provisionalSignerIp).toBeUndefined();
      expect(stored.provisionalSignerUserAgent).toBeUndefined();
      expect(stored.contentSnapshot).toBeUndefined();
      expect(stored.formVersionSnapshot).toBe(3);
    });

    it("rejects a non-admin without accessControl", async () => {
      const form = await createActiveForm();
      const res = await userAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: admin._id.toString()});
      expect(res.status).toBe(405);
      expect(await ConsentResponse.countDocuments({})).toBe(0);
    });

    it("warns at register when accessControl is not set", () => {
      const warn = spyOn(logger, "warn");
      try {
        buildApp();
        expect(
          warn.mock.calls.some((call) => String(call[0]).includes("without accessControl"))
        ).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it("lets a non-admin with consentResponse:signOnBehalf sign when accessControl is set", async () => {
      const app = await buildRbacApp();
      await UserModel.updateOne({_id: notAdmin._id}, {$set: {roles: ["intake-staff"]}});
      const agent = await authAsUser(app, "notAdmin");
      const form = await createActiveForm();

      const res = await agent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: admin._id.toString()})
        .expect(200);
      expect(res.body.data.provisionalSignedBy.name).toBe("Not Admin");
    });

    it("rejects a non-admin without the role when accessControl is set", async () => {
      const app = await buildRbacApp();
      const agent = await authAsUser(app, "notAdmin");
      const form = await createActiveForm();

      const res = await agent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: admin._id.toString()});
      expect(res.status).toBe(405);
    });

    it("rejects an admin without the role when accessControl is set", async () => {
      const app = await buildRbacApp();
      const agent = await authAsUser(app, "admin");
      const form = await createActiveForm();

      const res = await agent.post("/consent-responses/provisional").send({
        consentFormId: form._id.toString(),
        note: "Verbal",
        userId: notAdmin._id.toString(),
      });
      expect(res.status).toBe(405);
    });

    it("rejects a blank note", async () => {
      const form = await createActiveForm();
      await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "   ", userId: notAdmin._id.toString()})
        .expect(400);
    });

    it("rejects a note over 2000 characters", async () => {
      const form = await createActiveForm();
      await adminAgent
        .post("/consent-responses/provisional")
        .send({
          consentFormId: form._id.toString(),
          note: "x".repeat(2001),
          userId: notAdmin._id.toString(),
        })
        .expect(400);
    });

    it("rejects missing ids", async () => {
      await adminAgent.post("/consent-responses/provisional").send({note: "Verbal"}).expect(400);
    });

    it("rejects malformed ids", async () => {
      const form = await createActiveForm();
      const badUser = await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: "abc"})
        .expect(400);
      expect(badUser.body.title).toBe("userId is invalid");
      const badForm = await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: "abc", note: "Verbal", userId: notAdmin._id.toString()})
        .expect(400);
      expect(badForm.body.title).toBe("consentFormId is invalid");
    });

    it("rejects signing on your own behalf", async () => {
      const form = await createActiveForm();
      const res = await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: admin._id.toString()})
        .expect(400);
      expect(res.body.title).toBe("Cannot sign provisionally for yourself");
    });

    it("rejects an inactive form", async () => {
      const form = await createActiveForm({active: false});
      const res = await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: notAdmin._id.toString()})
        .expect(400);
      expect(res.body.title).toBe("Consent form is not active");
    });

    it("rejects a form that resolveConsentForms filters out for the target user", async () => {
      const app = buildApp({
        resolveConsentForms: (user, forms) =>
          String(user.id) === notAdmin._id.toString()
            ? forms.filter((form) => form.slug !== "intake")
            : forms,
      });
      const agent = await authAsUser(app, "admin");
      const form = await createActiveForm();
      const res = await agent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: notAdmin._id.toString()})
        .expect(400);
      expect(res.body.title).toBe("Consent form does not apply to this user");
    });

    it("returns 404 for an unknown user", async () => {
      const form = await createActiveForm();
      await adminAgent
        .post("/consent-responses/provisional")
        .send({
          consentFormId: form._id.toString(),
          note: "Verbal",
          userId: new mongoose.Types.ObjectId().toString(),
        })
        .expect(404);
    });

    it("returns 404 for an unknown form", async () => {
      await adminAgent
        .post("/consent-responses/provisional")
        .send({
          consentFormId: new mongoose.Types.ObjectId().toString(),
          note: "Verbal",
          userId: notAdmin._id.toString(),
        })
        .expect(404);
    });

    it("keeps the form pending for the user until they respond themselves", async () => {
      const form = await createActiveForm({captureSignature: false});
      await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Verbal", userId: notAdmin._id.toString()})
        .expect(200);

      const pending = await userAgent.get("/consents/pending").expect(200);
      expect(pending.body.data.map((item: {_id: string}) => item._id)).toEqual([
        form._id.toString(),
      ]);

      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id.toString(), locale: "en"})
        .expect(200);

      const after = await userAgent.get("/consents/pending").expect(200);
      expect(after.body.data).toHaveLength(0);
    });

    describe("with AuditApp registered", () => {
      beforeEach(() => {
        resetAuditRecorderForTests();
      });

      afterEach(() => {
        resetAuditRecorderForTests();
      });

      it("writes one AuditEvent naming the actor, target user, and form", async () => {
        const app = new TerrenoApp({
          skipListen: true,
          userModel: UserModel as unknown as UserMongooseModel,
        })
          .register(new AuditApp())
          .register(new ConsentApp({dispatchIntervalMs: 0}))
          .build();
        const agent = await authAsUser(app, "admin");
        await mongoose.connection.collection("auditevents").deleteMany({});
        const form = await createActiveForm();

        const res = await agent
          .post("/consent-responses/provisional")
          .send({
            consentFormId: form._id.toString(),
            note: "Verbal",
            userId: notAdmin._id.toString(),
          })
          .expect(200);
        await flushAuditRecorderForTests();

        const events = await mongoose.connection
          .collection("auditevents")
          .find({modelName: "ConsentResponse"})
          .toArray();
        expect(events).toHaveLength(1);
        expect(events[0].actorId.toString()).toBe(admin._id.toString());
        expect(events[0].recordId).toBe(res.body.data._id);
        expect(events[0].after.action).toBe("signOnBehalf");
        expect(events[0].after.userId).toBe(notAdmin._id.toString());
        expect(events[0].after.consentFormId).toBe(form._id.toString());
      });
    });
  });
  describe("provisional signatures on user-facing payloads", () => {
    let form: ConsentFormDocument;

    const signProvisionally = async (targetForm: ConsentFormDocument): Promise<string> => {
      const res = await adminAgent
        .post("/consent-responses/provisional")
        .set("User-Agent", "intake-desk")
        .send({
          consentFormId: targetForm._id.toString(),
          note: "Guardian agreed by phone",
          userId: notAdmin._id.toString(),
        })
        .expect(200);
      return res.body.data._id;
    };

    beforeEach(async () => {
      form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Telehealth consent"]]),
        order: 1,
        slug: "telehealth",
        title: "Telehealth consent",
        type: "agreement",
        version: 1,
      });
    });

    it("adds the signer name and time to the pending form, without the note", async () => {
      const responseId = await signProvisionally(form);
      const stored = await ConsentResponse.findExactlyOne({_id: responseId});

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].title).toBe("Telehealth consent");
      expect(res.body.data[0].content).toEqual({en: "# Telehealth consent"});
      expect(res.body.data[0].provisionalSignature).toEqual({
        signedAt: stored.agreedAt.toISOString(),
        signedByName: "Admin",
      });
      expect(JSON.stringify(res.body.data[0])).not.toContain("Guardian agreed by phone");
    });

    it("omits provisionalSignature on forms nobody signed provisionally", async () => {
      await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Privacy"]]),
        order: 2,
        slug: "privacy-notice",
        title: "Privacy",
        type: "privacy",
        version: 1,
      });
      await signProvisionally(form);

      const res = await userAgent.get("/consents/pending").expect(200);
      const privacy = res.body.data.find((item: {slug: string}) => item.slug === "privacy-notice");
      expect(privacy).toBeDefined();
      expect("provisionalSignature" in privacy).toBe(false);
    });

    it("uses the latest provisional signature for the form's current version", async () => {
      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date("2026-01-01T00:00:00.000Z"),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        provisional: true,
        provisionalNote: "Older",
        provisionalSignedBy: notAdmin._id,
        userId: notAdmin._id,
      });
      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date("2026-03-01T00:00:00.000Z"),
        consentFormId: form._id,
        formVersionSnapshot: 1,
        locale: "en",
        provisional: true,
        provisionalNote: "Newer",
        provisionalSignedBy: admin._id,
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data[0].provisionalSignature).toEqual({
        signedAt: "2026-03-01T00:00:00.000Z",
        signedByName: "Admin",
      });
    });

    it("ignores provisional signatures for an older form version", async () => {
      await ConsentResponse.create({
        agreed: true,
        agreedAt: new Date("2026-01-01T00:00:00.000Z"),
        consentFormId: form._id,
        formVersionSnapshot: 0,
        locale: "en",
        provisional: true,
        provisionalNote: "Old version",
        provisionalSignedBy: admin._id,
        userId: notAdmin._id,
      });

      const res = await userAgent.get("/consents/pending").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect("provisionalSignature" in res.body.data[0]).toBe(false);
    });

    it("lists provisional entries in /consents/my with the signer name only", async () => {
      await signProvisionally(form);

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data).toHaveLength(1);
      const entry = res.body.data[0];
      expect(entry.provisional).toBe(true);
      expect(entry.provisionalSignedBy).toEqual({name: "Admin"});
      expect(entry).not.toHaveProperty("provisionalNote");
      expect(entry).not.toHaveProperty("provisionalSignerIp");
      expect(entry).not.toHaveProperty("provisionalSignerUserAgent");
      expect(JSON.stringify(entry)).not.toContain("Guardian agreed by phone");
    });

    it("marks the user's own entries in /consents/my as not provisional", async () => {
      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id.toString(), locale: "en"})
        .expect(200);

      const res = await userAgent.get("/consents/my").expect(200);
      expect(res.body.data[0].provisional).toBe(false);
      expect(res.body.data[0].provisionalSignedBy).toBeNull();
    });

    it("includes every provisional field in the admin audit history", async () => {
      const responseId = await signProvisionally(form);
      const stored = await ConsentResponse.findExactlyOne({_id: responseId});

      const res = await adminAgent.get(`/consents/audit/${notAdmin._id}`).expect(200);
      expect(res.body.data).toHaveLength(1);
      const entry = res.body.data[0];
      expect(entry.provisional).toBe(true);
      expect(entry.provisionalSignedBy).toEqual({
        _id: admin._id.toString(),
        email: "admin@example.com",
        name: "Admin",
      });
      expect(entry.provisionalNote).toBe("Guardian agreed by phone");
      expect(entry.provisionalSignerIp).toBe(stored.provisionalSignerIp);
      expect(entry.provisionalSignerIp).toBeTruthy();
      expect(entry.provisionalSignerUserAgent).toBe("intake-desk");
    });
  });
  describe("GET /consent-responses/status", () => {
    let form: ConsentFormDocument;

    beforeEach(async () => {
      form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Release of information"]]),
        order: 1,
        slug: "release",
        title: "Release of information",
        type: "hipaa",
        version: 1,
      });
    });

    const buildStatusRbacApp = async (): Promise<express.Application> => {
      const access = createAccess({
        connection: mongoose.connection,
        defaultRoles: [
          {
            displayName: "Intake staff",
            name: "intake-staff",
            permissions: {consentResponse: ["signOnBehalf"]},
          },
        ],
        statements: terrenoStatements,
      });
      await access.roles.seedDefaults();
      return buildApp({accessControl: access});
    };

    it("returns pending, then provisional after a provisional sign", async () => {
      const before = await adminAgent
        .get(`/consent-responses/status?userId=${notAdmin._id}`)
        .expect(200);
      expect(before.body.data).toHaveLength(1);
      expect(before.body.data[0].form.title).toBe("Release of information");
      expect(before.body.data[0].status).toBe("pending");
      expect(before.body.data[0].isConsented).toBe(false);

      await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Phone", userId: notAdmin._id.toString()})
        .expect(200);

      const after = await adminAgent
        .get(`/consent-responses/status?userId=${notAdmin._id}`)
        .expect(200);
      expect(after.body.data[0].status).toBe("provisional");
      expect(after.body.data[0].isConsented).toBe(true);
      expect(after.body.data[0].provisional.note).toBe("Phone");
      expect(after.body.data[0].provisional.signedBy).toEqual({
        email: "admin@example.com",
        id: admin._id.toString(),
        name: "Admin",
      });
    });

    it("returns signed after the user agrees themselves", async () => {
      await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Phone", userId: notAdmin._id.toString()})
        .expect(200);
      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id.toString(), locale: "en"})
        .expect(200);

      const res = await adminAgent
        .get(`/consent-responses/status?userId=${notAdmin._id}`)
        .expect(200);
      expect(res.body.data[0].status).toBe("signed");
    });

    it("applies resolveConsentForms for the target user", async () => {
      const app = buildApp({
        resolveConsentForms: (user, forms) =>
          String(user.id) === notAdmin._id.toString() ? [] : forms,
      });
      const agent = await authAsUser(app, "admin");
      const res = await agent.get(`/consent-responses/status?userId=${notAdmin._id}`).expect(200);
      expect(res.body.data).toEqual([]);
    });

    it("rejects a missing userId", async () => {
      await adminAgent.get("/consent-responses/status").expect(400);
    });

    it("documents the provisional and status actions in OpenAPI", async () => {
      const app = buildApp();
      const res = await supertest(app).get("/openapi.json").expect(200);
      expect(res.body.paths["/consent-responses/status"].get).toBeDefined();
      expect(res.body.paths["/consent-responses/provisional"].post).toBeDefined();
    });

    it("returns 404 for an unknown user", async () => {
      await adminAgent
        .get(`/consent-responses/status?userId=${new mongoose.Types.ObjectId()}`)
        .expect(404);
    });

    it("returns 400 for a malformed userId", async () => {
      const res = await adminAgent.get("/consent-responses/status?userId=abc").expect(400);
      expect(res.body.title).toBe("userId is invalid");
    });

    it("rejects a non-admin without accessControl", async () => {
      await userAgent.get(`/consent-responses/status?userId=${admin._id}`).expect(405);
    });

    it("lets a non-admin with consentResponse:signOnBehalf read statuses", async () => {
      const app = await buildStatusRbacApp();
      await UserModel.updateOne({_id: notAdmin._id}, {$set: {roles: ["intake-staff"]}});
      const agent = await authAsUser(app, "notAdmin");
      const res = await agent.get(`/consent-responses/status?userId=${admin._id}`).expect(200);
      expect(res.body.data[0].status).toBe("pending");
    });

    it("rejects a non-admin without the role when accessControl is set", async () => {
      const app = await buildStatusRbacApp();
      const agent = await authAsUser(app, "notAdmin");
      await agent.get(`/consent-responses/status?userId=${admin._id}`).expect(405);
    });

    describe("with AuditApp registered", () => {
      beforeEach(() => {
        resetAuditRecorderForTests();
      });

      afterEach(() => {
        resetAuditRecorderForTests();
      });

      it("writes an AuditEvent for each status read", async () => {
        const app = new TerrenoApp({
          skipListen: true,
          userModel: UserModel as unknown as UserMongooseModel,
        })
          .register(new AuditApp())
          .register(new ConsentApp({dispatchIntervalMs: 0}))
          .build();
        const agent = await authAsUser(app, "admin");
        await mongoose.connection.collection("auditevents").deleteMany({});

        await agent.get(`/consent-responses/status?userId=${notAdmin._id}`).expect(200);
        await agent.get(`/consent-responses/status?userId=${notAdmin._id}`).expect(200);
        await flushAuditRecorderForTests();

        const events = await mongoose.connection
          .collection("auditevents")
          .find({modelName: "ConsentResponse"})
          .toArray();
        expect(events).toHaveLength(2);
        expect(events[0].actorId.toString()).toBe(admin._id.toString());
        expect(events[0].operation).toBe("read");
        expect(events[0].verb).toBe("viewed");
        expect(events[0].after).toEqual({action: "viewStatus", userId: notAdmin._id.toString()});
      });
    });
  });
  describe("POST /consent-responses/:id/void", () => {
    let form: ConsentFormDocument;

    const signProvisionally = async (): Promise<string> => {
      const res = await adminAgent
        .post("/consent-responses/provisional")
        .send({consentFormId: form._id.toString(), note: "Phone", userId: notAdmin._id.toString()})
        .expect(200);
      return res.body.data._id;
    };

    beforeEach(async () => {
      form = await ConsentForm.create({
        active: true,
        content: new Map([["en", "# Medication consent"]]),
        order: 1,
        slug: "medication",
        title: "Medication consent",
        type: "agreement",
        version: 1,
      });
    });

    it("voids a provisional signature and keeps the record", async () => {
      const responseId = await signProvisionally();
      const before = Date.now();

      const res = await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "  Signed for the wrong member  "})
        .expect(200);
      expect(res.body.data._id).toBe(responseId);

      const stored = await ConsentResponse.findExactlyOne({_id: responseId});
      expect(stored.voidedAt?.getTime()).toBeGreaterThanOrEqual(before);
      expect(stored.voidedBy?.toString()).toBe(admin._id.toString());
      expect(stored.voidReason).toBe("Signed for the wrong member");
      expect(stored.provisional).toBe(true);
      expect(stored.provisionalNote).toBe("Phone");
    });

    it("returns the form to pending in statuses and drops the pending notice", async () => {
      const responseId = await signProvisionally();
      const signed = await userAgent.get("/consents/pending").expect(200);
      expect(signed.body.data[0].provisionalSignature).toBeDefined();

      await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(200);

      const status = await adminAgent
        .get(`/consent-responses/status?userId=${notAdmin._id}`)
        .expect(200);
      expect(status.body.data[0].status).toBe("pending");
      expect(status.body.data[0].provisional).toBeUndefined();

      const pending = await userAgent.get("/consents/pending").expect(200);
      expect(pending.body.data).toHaveLength(1);
      expect("provisionalSignature" in pending.body.data[0]).toBe(false);
    });

    it("shows void fields in /consents/my and the admin audit history", async () => {
      const responseId = await signProvisionally();
      await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(200);
      const stored = await ConsentResponse.findExactlyOne({_id: responseId});

      const my = await userAgent.get("/consents/my").expect(200);
      expect(my.body.data[0].voidedAt).toBe(stored.voidedAt?.toISOString());
      expect(my.body.data[0]).not.toHaveProperty("voidReason");

      const audit = await adminAgent.get(`/consents/audit/${notAdmin._id}`).expect(200);
      expect(audit.body.data[0].voidedAt).toBe(stored.voidedAt?.toISOString());
      expect(audit.body.data[0].voidReason).toBe("Wrong member");
      expect(audit.body.data[0].voidedBy).toEqual({
        _id: admin._id.toString(),
        email: "admin@example.com",
        name: "Admin",
      });
    });

    it("rejects a blank reason", async () => {
      const responseId = await signProvisionally();
      await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "   "})
        .expect(400);
    });

    it("rejects voiding the user's own response", async () => {
      await userAgent
        .post("/consents/respond")
        .send({agreed: true, consentFormId: form._id.toString(), locale: "en"})
        .expect(200);
      const own = await ConsentResponse.findExactlyOne({userId: notAdmin._id});

      const res = await adminAgent
        .post(`/consent-responses/${own._id}/void`)
        .send({reason: "Mistake"})
        .expect(400);
      expect(res.body.title).toBe("Only provisional signatures can be voided");
    });

    it("rejects voiding twice", async () => {
      const responseId = await signProvisionally();
      await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(200);
      const res = await adminAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Again"})
        .expect(400);
      expect(res.body.title).toBe("Provisional signature is already voided");
    });

    it("returns 404 for an unknown response", async () => {
      await adminAgent
        .post(`/consent-responses/${new mongoose.Types.ObjectId()}/void`)
        .send({reason: "Wrong member"})
        .expect(404);
    });

    it("rejects a non-admin without accessControl", async () => {
      const responseId = await signProvisionally();
      await userAgent
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(405);
    });

    it("lets a non-admin with consentResponse:signOnBehalf void, and rejects one without", async () => {
      const responseId = await signProvisionally();
      const access = createAccess({
        connection: mongoose.connection,
        defaultRoles: [
          {
            displayName: "Intake staff",
            name: "intake-staff",
            permissions: {consentResponse: ["signOnBehalf"]},
          },
        ],
        statements: terrenoStatements,
      });
      await access.roles.seedDefaults();
      const app = buildApp({accessControl: access});

      const withoutRole = await authAsUser(app, "notAdmin");
      await withoutRole
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(405);

      await UserModel.updateOne({_id: notAdmin._id}, {$set: {roles: ["intake-staff"]}});
      const withRole = await authAsUser(app, "notAdmin");
      await withRole
        .post(`/consent-responses/${responseId}/void`)
        .send({reason: "Wrong member"})
        .expect(200);
    });

    describe("with AuditApp registered", () => {
      beforeEach(() => {
        resetAuditRecorderForTests();
      });

      afterEach(() => {
        resetAuditRecorderForTests();
      });

      it("writes an AuditEvent for the void", async () => {
        const app = new TerrenoApp({
          skipListen: true,
          userModel: UserModel as unknown as UserMongooseModel,
        })
          .register(new AuditApp())
          .register(new ConsentApp({dispatchIntervalMs: 0}))
          .build();
        const agent = await authAsUser(app, "admin");
        const created = await agent
          .post("/consent-responses/provisional")
          .send({
            consentFormId: form._id.toString(),
            note: "Phone",
            userId: notAdmin._id.toString(),
          })
          .expect(200);
        await flushAuditRecorderForTests();
        await mongoose.connection.collection("auditevents").deleteMany({});

        await agent
          .post(`/consent-responses/${created.body.data._id}/void`)
          .send({reason: "Wrong member"})
          .expect(200);
        await flushAuditRecorderForTests();

        const events = await mongoose.connection
          .collection("auditevents")
          .find({modelName: "ConsentResponse"})
          .toArray();
        expect(events).toHaveLength(1);
        expect(events[0].operation).toBe("update");
        expect(events[0].verb).toBe("updated");
        expect(events[0].recordId).toBe(created.body.data._id);
        expect(events[0].after).toEqual({
          action: "voidProvisional",
          consentFormId: form._id.toString(),
          userId: notAdmin._id.toString(),
        });
      });
    });
  });
});

describe("ConsentApp versionEvent", () => {
  let agents: {admin: TestAgent; user: TestAgent};

  // A legacy active form: activated by an update, so it never got an announcement event.
  const createV1 = async (slug: string): Promise<ConsentFormDocument> => {
    const form = await ConsentForm.create({
      active: false,
      content: new Map([["en", "# Terms v1"]]),
      order: 1,
      slug,
      title: "Terms v1",
      type: "terms",
      version: 1,
    });
    await ConsentForm.updateOne({_id: form._id}, {active: true});
    return (await ConsentForm.findById(form._id)) as ConsentFormDocument;
  };

  beforeEach(async () => {
    await setupDb();
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
    const app = buildApp();
    agents = {admin: await authAsUser(app, "admin"), user: await authAsUser(app, "notAdmin")};
  });

  afterEach(async () => {
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
  });

  describe("POST /consent-forms/:id/publish", () => {
    it("records a pending event with notify false when no body is sent", async () => {
      const form = await createV1("ve-nobody");
      const res = await agents.admin.post(`/consent-forms/${form._id}/publish`).expect(200);

      // The response is built before the background sweep, so it shows the initial state.
      expect(res.body.data.versionEvent.status).toBe("pending");
      expect(res.body.data.versionEvent.notify).toBe(false);
      expect(res.body.data.versionEvent.claimedAt).toBeUndefined();
      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.version).toBe(2);
      expect(created?.versionEvent?.notify).toBe(false);
    });

    it("records notify true when the body opts in", async () => {
      const form = await createV1("ve-notify");
      const res = await agents.admin
        .post(`/consent-forms/${form._id}/publish`)
        .send({notify: true})
        .expect(200);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
      expect(created?.versionEvent?.notify).toBe(true);
    });

    it("rejects a non-boolean notify with 400 and publishes nothing", async () => {
      const form = await createV1("ve-badnotify");
      await agents.admin
        .post(`/consent-forms/${form._id}/publish`)
        .send({notify: "yes"})
        .expect(400);
      expect(await ConsentForm.countDocuments({slug: "ve-badnotify"})).toBe(1);
    });

    it("rejects unknown body keys with 400", async () => {
      const form = await createV1("ve-badkey");
      await agents.admin.post(`/consent-forms/${form._id}/publish`).send({foo: 1}).expect(400);
      expect(await ConsentForm.countDocuments({slug: "ve-badkey"})).toBe(1);
    });

    it("rejects non-admins with 403", async () => {
      const form = await createV1("ve-nonadmin");
      await agents.user.post(`/consent-forms/${form._id}/publish`).send({notify: true}).expect(403);
    });

    it("leaves the old version without a versionEvent", async () => {
      const form = await createV1("ve-old");
      const res = await agents.admin.post(`/consent-forms/${form._id}/publish`).expect(200);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
      const old = await ConsentForm.findById(form._id);
      expect(old?.versionEvent?.status).toBeUndefined();
    });
  });

  describe("POST /consent-forms (admin create)", () => {
    const body = {
      content: {en: "# Privacy"},
      order: 2,
      slug: "ve-create",
      title: "Privacy",
      type: "privacy",
      version: 1,
    };

    it("records a pending event with notify false for an active form", async () => {
      const res = await agents.admin
        .post("/consent-forms")
        .send({...body, active: true})
        .expect(201);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
      expect(created?.versionEvent?.notify).toBe(false);
    });

    it("records no event for an inactive form", async () => {
      const inactive = await agents.admin
        .post("/consent-forms")
        .send({...body, active: false})
        .expect(201);
      const active = await agents.admin
        .post("/consent-forms")
        .send({...body, active: true, slug: "ve-create-active"})
        .expect(201);

      const created = await ConsentForm.findById(inactive.body.data._id);
      expect(created?.versionEvent?.status).toBeUndefined();
      const activeDoc = await ConsentForm.findById(active.body.data._id);
      expect(activeDoc?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
    });

    it("strips a client-sent versionEvent", async () => {
      const res = await agents.admin
        .post("/consent-forms")
        .send({
          ...body,
          active: false,
          versionEvent: {notify: true, status: "done"},
        })
        .expect(201);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeUndefined();
      expect(created?.versionEvent?.notify).toBeUndefined();
    });

    it("drops dotted versionEvent paths on create and still records the pending event", async () => {
      const res = await agents.admin
        .post("/consent-forms")
        .send({
          ...body,
          active: true,
          "versionEvent.notify": true,
          "versionEvent.status": "done",
        })
        .expect(201);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
      expect(created?.versionEvent?.notify).toBe(false);
    });

    it("records an event when a non-boolean active value is cast to true", async () => {
      const res = await agents.admin
        .post("/consent-forms")
        .send({...body, active: "true"})
        .expect(201);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.active).toBe(true);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
    });

    it("overrides a client-sent versionEvent on an active form with the server's", async () => {
      const res = await agents.admin
        .post("/consent-forms")
        .send({...body, active: true, versionEvent: {notify: true, status: "done"}})
        .expect(201);

      const created = await ConsentForm.findById(res.body.data._id);
      expect(created?.versionEvent?.status).toBeOneOf(["pending", "processing", "done"]);
      expect(created?.versionEvent?.notify).toBe(false);
    });
  });

  describe("PATCH /consent-forms/:id versionEvent", () => {
    it("ignores client writes to versionEvent, nested or dotted, but applies normal edits", async () => {
      const form = await createV1("ve-patch");
      await agents.admin
        .patch(`/consent-forms/${form._id}`)
        .send({title: "Edited", versionEvent: {notify: true, status: "pending"}});
      await agents.admin
        .patch(`/consent-forms/${form._id}`)
        .send({"versionEvent.notify": true, "versionEvent.status": "pending"});

      const stored = await ConsentForm.findById(form._id);
      expect(stored?.title).toBe("Edited");
      expect(stored?.versionEvent?.status).toBeUndefined();
      expect(stored?.versionEvent?.notify).toBeUndefined();
    });
  });

  describe("direct registration", () => {
    it("logs a failed sweep instead of throwing when no user model resolves", async () => {
      const errorSpy = spyOn(logger, "error");
      const stub = {
        getUserModel: () => {
          throw new Error("no User model registered");
        },
      } as unknown as TerrenoApp;

      new ConsentApp({dispatchIntervalMs: 0}).register(express(), undefined, stub);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const logged = JSON.stringify(errorSpy.mock.calls);
      errorSpy.mockRestore();
      expect(logged).toContain("Consent version sweep failed");
    });
  });

  describe("GET /consent-forms/:id", () => {
    it("returns versionEvent to admins", async () => {
      const form = await createV1("ve-read");
      const published = await agents.admin
        .post(`/consent-forms/${form._id}/publish`)
        .send({notify: true})
        .expect(200);

      const res = await agents.admin.get(`/consent-forms/${published.body.data._id}`).expect(200);
      expect(res.body.data.versionEvent.status).toBeOneOf(["pending", "processing", "done"]);
      expect(res.body.data.versionEvent.notify).toBe(true);
    });
  });
});

describe("ConsentApp version event dispatch", () => {
  const events: Array<{eventId: string; users: unknown[]; notify: boolean}> = [];
  const hook = async (event: {eventId: string; users: unknown[]; notify: boolean}) => {
    events.push(event);
  };

  const pollUntil = async (check: () => boolean | Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (await check()) {
        return;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("pollUntil timed out");
  };

  beforeEach(async () => {
    await setupDb();
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
    events.length = 0;
  });

  afterEach(async () => {
    await Promise.all([ConsentForm.deleteMany({}), ConsentResponse.deleteMany({})]);
  });

  it("calls onConsentVersionPublished after an active admin create without a restart", async () => {
    const app = buildApp({
      dispatchIntervalMs: 0,
      onConsentVersionPublished: hook,
    } as ConsentAppOptions);
    const adminAgent = await authAsUser(app, "admin");

    const res = await adminAgent
      .post("/consent-forms")
      .send({
        active: true,
        content: {en: "# Dispatch on create"},
        order: 1,
        slug: "dispatch-create",
        title: "Dispatch create",
        type: "terms",
        version: 1,
      })
      .expect(201);

    await pollUntil(() => events.length > 0);
    expect(events[0].eventId).toBe(`${res.body.data._id}:1`);
    expect(events[0].users.length).toBeGreaterThan(0);
  });

  it("calls the hook after publish with notify carried through", async () => {
    const app = buildApp({
      dispatchIntervalMs: 0,
      onConsentVersionPublished: hook,
    } as ConsentAppOptions);
    const adminAgent = await authAsUser(app, "admin");
    const form = await ConsentForm.create({
      active: true,
      content: new Map([["en", "# v1"]]),
      order: 1,
      slug: "dispatch-publish",
      title: "Dispatch publish",
      type: "terms",
      version: 1,
    });

    await adminAgent.post(`/consent-forms/${form._id}/publish`).send({notify: true}).expect(200);

    await pollUntil(() => events.length > 0);
    expect(events[0].notify).toBe(true);
    expect(events[0].eventId.endsWith(":2")).toBe(true);
  });

  it("dispatches an event created before register on startup", async () => {
    const form = await ConsentForm.create({
      active: true,
      content: new Map([["en", "# pre-registered"]]),
      order: 1,
      slug: "dispatch-register",
      title: "Dispatch register",
      type: "terms",
      version: 1,
      versionEvent: {notify: false, status: "pending"},
    });

    buildApp({dispatchIntervalMs: 0, onConsentVersionPublished: hook} as ConsentAppOptions);

    await pollUntil(() => events.length > 0);
    expect(events[0].eventId).toBe(`${form._id}:1`);
  });

  it("sweeps a stale processing event on the interval timer", async () => {
    const claimedAt = DateTime.now().minus({minutes: 20}).toJSDate();
    const form = await ConsentForm.create({
      active: true,
      content: new Map([["en", "# stale"]]),
      order: 1,
      slug: "dispatch-stale",
      title: "Dispatch stale",
      type: "terms",
      version: 1,
      versionEvent: {claimedAt, notify: false, status: "processing"},
    });

    buildApp({dispatchIntervalMs: 50, onConsentVersionPublished: hook} as ConsentAppOptions);

    await pollUntil(() => events.some((event) => event.eventId === `${form._id}:1`));
  });

  it("responds to publish with 200 before the hook resolves", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowHook = async (event: {eventId: string; users: unknown[]; notify: boolean}) => {
      await gate;
      events.push(event);
    };
    const app = buildApp({
      dispatchIntervalMs: 0,
      onConsentVersionPublished: slowHook,
    } as ConsentAppOptions);
    const adminAgent = await authAsUser(app, "admin");
    const form = await ConsentForm.create({
      active: true,
      content: new Map([["en", "# v1"]]),
      order: 1,
      slug: "dispatch-deferred",
      title: "Dispatch deferred",
      type: "terms",
      version: 1,
    });

    await adminAgent.post(`/consent-forms/${form._id}/publish`).send({notify: true}).expect(200);

    expect(events).toHaveLength(0);
    release();
    // A sweep left over from an earlier test's app may claim the event with its own hook, so
    // wait on the shared events list rather than on this app's hook having started.
    await pollUntil(() => events.length > 0);
    expect(events[0].notify).toBe(true);
  });

  it("creates no interval timer when dispatchIntervalMs is 0", async () => {
    const spy = spyOn(globalThis, "setInterval");
    buildApp({dispatchIntervalMs: 0, onConsentVersionPublished: hook} as ConsentAppOptions);
    const zeroCalls = spy.mock.calls.filter((call) => call[1] === 0).length;
    spy.mockClear();
    const timedApp = buildApp({
      dispatchIntervalMs: 12345,
      onConsentVersionPublished: hook,
    } as ConsentAppOptions);
    const timedCalls = spy.mock.calls.filter((call) => call[1] === 12345).length;
    spy.mockRestore();

    expect(timedApp).toBeDefined();
    expect(timedCalls).toBe(1);
    expect(zeroCalls).toBe(0);
  });
});
