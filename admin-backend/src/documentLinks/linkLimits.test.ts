import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  createAuditEventModel,
  flushAuditRecorderForTests,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import {expectAPIError, freezeTime} from "@terreno/test";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {DocumentStorageApp} from "../documentStorageApp";
import {DocumentLink} from "./documentLinkModel";

type Mail = {to: string; subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
}

const buildApp = (): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  new AuditApp().register(app);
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

const downloadBytes = (app: express.Application, session: string): supertest.Test => {
  return supertest(app)
    .post("/documents/links/download")
    .buffer(true)
    .parse((response, cb) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const isJson = String(response.headers["content-type"] ?? "").includes("application/json");
        cb(null, isJson ? JSON.parse(text) : text);
      });
    })
    .set("Authorization", `DocumentLink ${session}`);
};

const startCode = async (h: Harness, token: string): Promise<string> => {
  await supertest(h.app)
    .post("/document-links/access/start")
    .send({email: "r@example.com", token})
    .expect(202);
  return lastCode(h.mails);
};

const verifySession = async (h: Harness, token: string): Promise<string> => {
  const code = await startCode(h, token);
  const res = await supertest(h.app)
    .post("/document-links/access/verify")
    .send({code, email: "r@example.com", token})
    .expect(200);
  return res.body.data.session;
};

describe("document links: expiry and download limits", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;

  const share = async (extra: Record<string, unknown> = {}): Promise<supertest.Response> => {
    return owner
      .post("/document-links/share")
      .send({key: "note.txt", recipientEmail: "r@example.com", ...extra});
  };

  const shareOk = async (
    extra: Record<string, unknown> = {}
  ): Promise<{id: string; token: string}> => {
    const res = await share(extra);
    expect(res.status).toBe(201);
    return {id: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
  };

  const expireNow = async (id: string): Promise<void> => {
    await DocumentLink.updateOne(
      {_id: id},
      {expiresAt: DateTime.now().minus({minutes: 1}).toJSDate()}
    );
  };

  const auditRows = async (
    linkId: string,
    shareAction: string
  ): Promise<Array<{after?: Record<string, unknown>}>> => {
    await flushAuditRecorderForTests();
    const AuditEvent = createAuditEventModel(mongoose.connection);
    const rows = await AuditEvent.find({modelName: "DocumentLink", recordId: linkId});
    return rows.filter((row) => row.after?.shareAction === shareAction);
  };

  beforeEach(async () => {
    await setupDb();
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
    await mongoose.connection.collection("auditevents").deleteMany({});
    h = buildApp();
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    ownerId = String(user?._id);
    await h.adapter.put({
      body: Buffer.from("hello"),
      contentType: "text/plain",
      key: `users/${ownerId}/note.txt`,
    });
    owner = await authAsUser(h.app, "notAdmin");
  });

  afterEach(() => {
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  describe("create options", () => {
    it("rejects expiresInHours of 0, 721 and 1.5 with 400", async () => {
      for (const expiresInHours of [0, 721, 1.5]) {
        const res = await share({expiresInHours});
        expectAPIError(res, {status: 400});
      }
      const list = await owner.get("/document-links").expect(200);
      expect(list.body.data).toHaveLength(0);
      const valid = await share({expiresInHours: 24});
      expect(valid.status).toBe(201);
    });

    it("rejects maxDownloads of 0, 101 and 1.5 with 400", async () => {
      for (const maxDownloads of [0, 101, 1.5]) {
        const res = await share({maxDownloads});
        expectAPIError(res, {status: 400});
      }
      const valid = await share({maxDownloads: 5});
      expect(valid.status).toBe(201);
    });

    it("defaults expiresAt to 168 hours from now and maxDownloads to null", async () => {
      const now = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      freezeTime(now);
      const res = await share();
      expect(res.status).toBe(201);
      const {link} = res.body.data;
      expect(DateTime.fromISO(link.expiresAt).toMillis()).toBe(now.plus({hours: 168}).toMillis());
      expect(link.maxDownloads).toBeNull();
      expect(link.downloadCount).toBe(0);
      const explicit = await share({expiresInHours: 24});
      expect(explicit.status).toBe(201);
      expect(DateTime.fromISO(explicit.body.data.link.expiresAt).toMillis()).toBe(
        now.plus({hours: 24}).toMillis()
      );
    });

    it("accepts the boundaries 1 and 720 hours, and maxDownloads 1, 100 and null", async () => {
      const now = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      freezeTime(now);
      const short = await share({expiresInHours: 1, maxDownloads: 1});
      expect(short.status).toBe(201);
      expect(DateTime.fromISO(short.body.data.link.expiresAt).toMillis()).toBe(
        now.plus({hours: 1}).toMillis()
      );
      expect(short.body.data.link.maxDownloads).toBe(1);

      const long = await share({expiresInHours: 720, maxDownloads: 100});
      expect(long.status).toBe(201);
      expect(DateTime.fromISO(long.body.data.link.expiresAt).toMillis()).toBe(
        now.plus({hours: 720}).toMillis()
      );
      expect(long.body.data.link.maxDownloads).toBe(100);

      const unlimited = await share({maxDownloads: null});
      expect(unlimited.status).toBe(201);
      expect(unlimited.body.data.link.maxDownloads).toBeNull();
    });
  });

  describe("download limits", () => {
    it("allows one download with maxDownloads 1, then answers 410 Link already used", async () => {
      const {id, token} = await shareOk({maxDownloads: 1});
      const session = await verifySession(h, token);

      const first = await downloadBytes(h.app, session);
      expect(first.status).toBe(200);
      expect(first.body).toBe("hello");

      const second = await downloadBytes(h.app, session);
      expectAPIError(second, {status: 410, title: "Link already used"});
      expect(String(second.body)).not.toContain("hello");

      const status = await supertest(h.app).post("/document-links/access/status").send({token});
      expect(status.status).toBe(200);
      expect(status.body.data.status).toBe("used");

      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.downloadCount).toBe(1);
      expect(read.body.data.status).toBe("used");
    });

    it("lets exactly one of two simultaneous downloads win on a maxDownloads 1 link", async () => {
      const {id, token} = await shareOk({maxDownloads: 1});
      const session = await verifySession(h, token);

      const results = await Promise.all([
        downloadBytes(h.app, session),
        downloadBytes(h.app, session),
      ]);
      const statuses = results.map((res) => res.status).sort();
      expect(statuses).toEqual([200, 410]);
      const loser = results.find((res) => res.status === 410) as supertest.Response;
      expectAPIError(loser, {status: 410, title: "Link already used"});

      expect(await auditRows(id, "downloaded")).toHaveLength(1);
      expect(await auditRows(id, "refused")).toHaveLength(1);
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.downloadCount).toBe(1);
    });

    it("allows unlimited downloads when maxDownloads is null", async () => {
      const {id, token} = await shareOk({maxDownloads: null});
      const session = await verifySession(h, token);
      for (let i = 0; i < 3; i++) {
        const res = await downloadBytes(h.app, session);
        expect(res.status).toBe(200);
        expect(res.body).toBe("hello");
      }
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.downloadCount).toBe(3);
      expect(read.body.data.status).toBe("active");
    });

    it("stops at maxDownloads 2 on the third download", async () => {
      const {token} = await shareOk({maxDownloads: 2});
      const session = await verifySession(h, token);
      expect((await downloadBytes(h.app, session)).status).toBe(200);
      expect((await downloadBytes(h.app, session)).status).toBe(200);
      const third = await downloadBytes(h.app, session);
      expectAPIError(third, {status: 410, title: "Link already used"});
    });

    it("writes one refused audit row with detail.status used for a refused download", async () => {
      const {id, token} = await shareOk({maxDownloads: 1});
      const session = await verifySession(h, token);
      await downloadBytes(h.app, session).expect(200);
      await downloadBytes(h.app, session).expect(410);

      const refused = await auditRows(id, "refused");
      expect(refused).toHaveLength(1);
      expect((refused[0].after?.detail as {status?: string} | undefined)?.status).toBe("used");
    });
  });

  describe("expiry", () => {
    it("reports expired once the clock passes expiresAt, and refuses start without mailing", async () => {
      const start = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      const restore = freezeTime(start, {restoreAfterEach: true});
      const {id, token} = await shareOk({expiresInHours: 1});
      restore();
      freezeTime(start.plus({hours: 2}));

      const status = await supertest(h.app).post("/document-links/access/status").send({token});
      expect(status.status).toBe(200);
      expect(status.body.data.status).toBe("expired");

      const res = await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token});
      expectAPIError(res, {status: 410, title: "Link expired"});
      expect(h.mails).toHaveLength(0);

      const refused = await auditRows(id, "refused");
      expect(refused).toHaveLength(1);
      expect((refused[0].after?.detail as {status?: string} | undefined)?.status).toBe("expired");
    });

    it("refuses verify on a link that expired after the code was sent", async () => {
      const {id, token} = await shareOk();
      const code = await startCode(h, token);
      await expireNow(id);
      const res = await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code, email: "r@example.com", token});
      expectAPIError(res, {status: 410, title: "Link expired"});
    });

    it("refuses download with a live session once the link has expired, sending no bytes", async () => {
      const {id, token} = await shareOk();
      const session = await verifySession(h, token);
      await expireNow(id);
      const res = await downloadBytes(h.app, session);
      expectAPIError(res, {status: 410, title: "Link expired"});
      expect(String(res.body)).not.toContain("hello");

      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.downloadCount).toBe(0);
      expect(read.body.data.status).toBe("expired");

      const refused = await auditRows(id, "refused");
      expect(refused).toHaveLength(1);
      expect((refused[0].after?.detail as {status?: string} | undefined)?.status).toBe("expired");
      expect(await auditRows(id, "downloaded")).toHaveLength(0);
    });
  });

  describe("link prefetch safety", () => {
    it("does not count ten status calls and ten start calls on a single-download link", async () => {
      const {id, token} = await shareOk({maxDownloads: 1});
      for (let i = 0; i < 10; i++) {
        await supertest(h.app).post("/document-links/access/status").send({token}).expect(200);
      }
      for (let i = 0; i < 10; i++) {
        await supertest(h.app)
          .post("/document-links/access/start")
          .send({email: "r@example.com", token})
          .expect(202);
      }
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.downloadCount).toBe(0);
      expect(read.body.data.status).toBe("active");

      const session = await verifySession(h, token);
      const dl = await downloadBytes(h.app, session);
      expect(dl.status).toBe(200);
      expect(dl.body).toBe("hello");
    });
  });
});
