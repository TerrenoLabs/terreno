import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  createAuditEventModel,
  flushAuditRecorderForTests,
  generateTokens,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import {authWithToken, expectAPIError, freezeTime} from "@terreno/test";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {DocumentStorageApp} from "../documentStorageApp";

type Mail = {to: string; subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";
const RECIPIENT = "r@example.com";
const ACTIVITY_FIELDS = ["created", "detail", "ip", "recipientEmail", "shareAction", "userAgent"];

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
}

const buildApp = ({withAudit = true}: {withAudit?: boolean} = {}): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  if (withAudit) {
    new AuditApp().register(app);
  }
  new DocumentStorageApp({
    access: "authenticated",
    adapter,
    sharing: {
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail: async (mail: Mail): Promise<void> => {
        mails.push(mail);
      },
    },
  }).register(app);
  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  return {adapter, app, mails};
};

const lastCode = (mails: Mail[]): string => {
  const match = mails[mails.length - 1]?.text.match(/\b(\d{6})\b/);
  return match?.[1] ?? "";
};

const tokenFromUrl = (url: string): string => url.slice(`${APP_BASE_URL}/share/`.length);

const clearAuditModel = (): void => {
  resetAuditRecorderForTests();
  if (mongoose.connection.models.TerrenoAuditEvent) {
    mongoose.connection.deleteModel("TerrenoAuditEvent");
  }
};

describe("document links: owner activity", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;
  let admin: Awaited<ReturnType<typeof authAsUser>>;
  let clock: DateTime;

  // Each step runs one second after the previous one so "newest first" is unambiguous.
  const tick = (): void => {
    clock = clock.plus({seconds: 1});
    freezeTime(clock);
  };

  const shareOk = async (key = "note.txt"): Promise<{id: string; token: string}> => {
    const res = await owner.post("/document-links/share").send({key, recipientEmail: RECIPIENT});
    expect(res.status).toBe(201);
    return {id: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
  };

  // The full T9 recipient flow: status, start (code emailed), verify, download.
  const runFullFlow = async (token: string): Promise<void> => {
    tick();
    await supertest(h.app).post("/document-links/access/status").send({token}).expect(200);
    tick();
    await supertest(h.app)
      .post("/document-links/access/start")
      .set("User-Agent", "ActivityTest/1.0")
      .send({email: RECIPIENT, token})
      .expect(202);
    const code = lastCode(h.mails);
    tick();
    const verify = await supertest(h.app)
      .post("/document-links/access/verify")
      .set("User-Agent", "ActivityTest/1.0")
      .send({code, email: RECIPIENT, token})
      .expect(200);
    tick();
    await supertest(h.app)
      .post("/documents/links/download")
      .set("User-Agent", "ActivityTest/1.0")
      .set("Authorization", `DocumentLink ${verify.body.data.session}`)
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => cb(null, Buffer.concat(chunks).toString("utf8")));
      })
      .expect(200);
    tick();
  };

  beforeEach(async () => {
    await setupDb();
    clearAuditModel();
    await mongoose.connection.collection("auditevents").deleteMany({});
    h = buildApp();
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    ownerId = String(user?._id);
    for (const key of ["note.txt", "other.txt"]) {
      await h.adapter.put({
        body: Buffer.from("hello"),
        contentType: "text/plain",
        key: `users/${ownerId}/${key}`,
      });
    }
    owner = await authAsUser(h.app, "notAdmin");
    admin = await authAsUser(h.app, "admin");
    clock = DateTime.now().startOf("second");
    freezeTime(clock);
  });

  afterEach(() => {
    clearAuditModel();
  });

  describe("GET /document-links/:id/activity", () => {
    it("after the full share flow returns five rows, newest first, newest downloaded", async () => {
      const {id, token} = await shareOk();
      await runFullFlow(token);
      await flushAuditRecorderForTests();

      const res = await owner.get(`/document-links/${id}/activity`).expect(200);
      const rows = res.body.data as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(5);
      expect(rows[0]?.shareAction).toBe("downloaded");
      expect(rows[4]?.shareAction).toBe("created");

      const times = rows.map((row) => DateTime.fromISO(String(row.created)).toMillis());
      for (let i = 1; i < times.length; i++) {
        expect(times[i - 1]).toBeGreaterThan(times[i] as number);
      }

      const downloaded = rows[0] as Record<string, unknown>;
      expect(downloaded.recipientEmail).toBe(RECIPIENT);
      expect(typeof downloaded.ip).toBe("string");
      expect(downloaded.userAgent).toBe("ActivityTest/1.0");
    });

    it("returns only the activity fields on each row", async () => {
      const {id, token} = await shareOk();
      await runFullFlow(token);
      await flushAuditRecorderForTests();

      const res = await owner.get(`/document-links/${id}/activity`).expect(200);
      for (const row of res.body.data as Array<Record<string, unknown>>) {
        for (const key of Object.keys(row)) {
          expect(ACTIVITY_FIELDS).toContain(key);
        }
        expect(row.shareAction).toBeTruthy();
        expect(row.created).toBeTruthy();
      }
    });

    it("never includes another link's rows", async () => {
      const first = await shareOk("note.txt");
      tick();
      const second = await shareOk("other.txt");
      await runFullFlow(second.token);
      await flushAuditRecorderForTests();

      const res = await owner.get(`/document-links/${first.id}/activity`).expect(200);
      const rows = res.body.data as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.shareAction).toBe("created");

      const secondRes = await owner.get(`/document-links/${second.id}/activity`).expect(200);
      expect(secondRes.body.data).toHaveLength(5);
    });

    it("ignores audit rows for the same record id from another source", async () => {
      const {id} = await shareOk();
      await flushAuditRecorderForTests();
      const AuditEvent = createAuditEventModel(mongoose.connection);
      await AuditEvent.create({
        after: {shareAction: "downloaded"},
        modelName: "DocumentLink",
        operation: "update",
        recordId: id,
        source: "modelRouter",
        verb: "updated",
      });

      const res = await owner.get(`/document-links/${id}/activity`).expect(200);
      const rows = res.body.data as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.shareAction).toBe("created");
    });

    it("returns at most 200 rows, the newest ones", async () => {
      const {id} = await shareOk();
      await flushAuditRecorderForTests();
      const AuditEvent = createAuditEventModel(mongoose.connection);
      const base = clock.plus({minutes: 1});
      const extra = Array.from({length: 210}, (_, i) => ({
        after: {
          ip: "127.0.0.1",
          recipientEmail: RECIPIENT,
          shareAction: "opened",
          userAgent: `bulk-${i}`,
        },
        created: base.plus({seconds: i}).toJSDate(),
        modelName: "DocumentLink",
        operation: "update",
        recordId: id,
        source: "share",
        verb: "updated",
      }));
      await AuditEvent.collection.insertMany(extra);

      const res = await owner.get(`/document-links/${id}/activity`).expect(200);
      const rows = res.body.data as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(200);
      expect(rows[0]?.userAgent).toBe("bulk-209");
      expect(rows[199]?.userAgent).toBe("bulk-10");
    });

    it("answers 404 to another non-admin user", async () => {
      const {id} = await shareOk();
      const userB = await UserModel.create({email: "userb@example.com", name: "User B"});
      const {token} = await generateTokens(
        userB as unknown as Parameters<typeof generateTokens>[0]
      );
      const agent = await authWithToken(h.app, {token});
      const res = await agent.get(`/document-links/${id}/activity`);
      expectAPIError(res, {status: 404});
    });

    it("answers 404 to an admin who does not own the link", async () => {
      const {id} = await shareOk();
      const res = await admin.get(`/document-links/${id}/activity`);
      expectAPIError(res, {status: 404});
    });

    it("answers 404 for an unknown link id", async () => {
      const res = await owner.get(`/document-links/${new mongoose.Types.ObjectId()}/activity`);
      expectAPIError(res, {status: 404});
    });

    it("answers 401 without a token", async () => {
      const {id} = await shareOk();
      const res = await supertest(h.app).get(`/document-links/${id}/activity`);
      expect(res.status).toBe(401);
    });

    it("answers 503 Audit log unavailable when AuditApp is not registered", async () => {
      const {id} = await shareOk();
      await flushAuditRecorderForTests();
      clearAuditModel();

      const noAudit = buildApp({withAudit: false});
      const ownerDoc = await UserModel.findById(ownerId);
      const {token} = await generateTokens(
        ownerDoc as unknown as Parameters<typeof generateTokens>[0]
      );
      const agent = await authWithToken(noAudit.app, {token});
      const res = await agent.get(`/document-links/${id}/activity`);
      expectAPIError(res, {status: 503, title: "Audit log unavailable"});
    });
  });
});
