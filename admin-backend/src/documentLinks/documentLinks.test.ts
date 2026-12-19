import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {Readable} from "node:stream";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  createAuditEventModel,
  flushAuditRecorderForTests,
  logger,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  setupAuth,
  type UserModel as UserModelType,
} from "@terreno/api";
import {authAsUser, getBaseServer, setupDb, UserModel} from "@terreno/api/testing";
import {expectAPIError} from "@terreno/test";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import type {DocumentStorageOptions} from "../documentStorageApp";
import {DocumentStorageApp} from "../documentStorageApp";
import {DocumentLink} from "./documentLinkModel";

type Sharing = NonNullable<DocumentStorageOptions["sharing"]>;
type Mail = {to: string; subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";
const ALLOWED_AUDIT_KEYS = ["shareAction", "recipientEmail", "ip", "userAgent", "detail"];

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
  requestUrls: string[];
}

const buildApp = ({
  access = "authenticated",
  withAudit = true,
  sharing,
}: {
  access?: DocumentStorageOptions["access"];
  withAudit?: boolean;
  sharing?: Partial<Sharing> | null;
} = {}): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const requestUrls: string[] = [];
  const app = getBaseServer();
  app.use((req, _res, next) => {
    requestUrls.push(req.originalUrl);
    next();
  });
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  if (withAudit) {
    new AuditApp().register(app);
  }
  const options: DocumentStorageOptions = {access, adapter};
  if (sharing !== null) {
    options.sharing = {
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail: async (mail: Mail): Promise<void> => {
        mails.push(mail);
      },
      ...sharing,
    };
  }
  new DocumentStorageApp(options).register(app);
  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  return {adapter, app, mails, requestUrls};
};

const idOf = async (email: string): Promise<string> => {
  const user = await UserModel.findOne({email});
  return String(user?._id);
};

const putFile = async (
  adapter: MemoryStorageAdapter,
  key: string,
  body: string,
  contentType = "text/plain"
): Promise<void> => {
  await adapter.put({body: Buffer.from(body), contentType, key});
};

const lastCode = (mails: Mail[]): string => {
  const match = mails[mails.length - 1]?.text.match(/\b(\d{6})\b/);
  return match?.[1] ?? "";
};

const wrongCodeFor = (code: string): string => (code === "000000" ? "000001" : "000000");

const tokenFromUrl = (url: string): string => url.slice(`${APP_BASE_URL}/share/`.length);

const downloadBytes = (app: express.Application, session: string | undefined): supertest.Test => {
  const req = supertest(app)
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
    });
  if (session) {
    req.set("Authorization", `DocumentLink ${session}`);
  }
  return req;
};

const startAndVerify = async (
  h: Harness,
  token: string,
  email = "r@example.com"
): Promise<{session: string; verifyBody: Record<string, unknown>}> => {
  await supertest(h.app).post("/document-links/access/start").send({email, token}).expect(202);
  const code = lastCode(h.mails);
  const res = await supertest(h.app)
    .post("/document-links/access/verify")
    .send({code, email, token})
    .expect(200);
  return {session: res.body.data.session, verifyBody: res.body.data};
};

describe("document links: share a file, verify a code, download", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;
  let admin: Awaited<ReturnType<typeof authAsUser>>;

  const share = async (
    key = "note.txt",
    recipientEmail = "R@Example.com "
  ): Promise<supertest.Response> => {
    return owner.post("/document-links/share").send({key, recipientEmail});
  };

  beforeEach(async () => {
    await setupDb();
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
    await mongoose.connection.collection("auditevents").deleteMany({});
    h = buildApp();
    ownerId = await idOf("notAdmin@example.com");
    await putFile(h.adapter, `users/${ownerId}/note.txt`, "hello");
    owner = await authAsUser(h.app, "notAdmin");
    admin = await authAsUser(h.app, "admin");
  });

  afterEach(() => {
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  describe("configuration", () => {
    it("throws when appBaseUrl is missing", () => {
      expect(
        () =>
          new DocumentStorageApp({
            adapter: new MemoryStorageAdapter(),
            sharing: {
              appBaseUrl: "",
              codeSecret: "s",
              sendMail: async () => undefined,
            },
          })
      ).toThrow("DocumentStorageApp sharing requires appBaseUrl and codeSecret");
    });

    it("throws when codeSecret is missing", () => {
      expect(
        () =>
          new DocumentStorageApp({
            adapter: new MemoryStorageAdapter(),
            sharing: {
              appBaseUrl: APP_BASE_URL,
              codeSecret: "",
              sendMail: async () => undefined,
            },
          })
      ).toThrow("DocumentStorageApp sharing requires appBaseUrl and codeSecret");
    });

    it("mounts no document-links routes without sharing, and does mount them with it", async () => {
      const plain = buildApp({sharing: null});
      await putFile(plain.adapter, `users/${ownerId}/note.txt`, "hello");
      const plainAgent = await authAsUser(plain.app, "notAdmin");
      await plainAgent
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "a@b.co"})
        .expect(404);
      await owner
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "a@b.co"})
        .expect(201);
    });

    it("answers 403 to a non-admin on every owner API when Documents is admin-only", async () => {
      const adminOnly = buildApp({access: "admin"});
      const agent = await authAsUser(adminOnly.app, "notAdmin");
      await putFile(adminOnly.adapter, `users/${ownerId}/note.txt`, "hello");
      await agent
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "a@b.co"})
        .expect(403);
      await agent.post("/document-links/request").send({recipientEmail: "a@b.co"}).expect(403);
      await agent.get("/document-links").expect(403);
      const admin = await authAsUser(adminOnly.app, "admin");
      await admin.get("/document-links").expect(200);
    });

    it("answers 403 Sharing is not enabled when canShare is false, and saves nothing", async () => {
      const denied = buildApp({sharing: {canShare: () => false}});
      const agent = await authAsUser(denied.app, "notAdmin");
      await putFile(denied.adapter, `users/${ownerId}/note.txt`, "hello");
      const res = await agent
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "r@example.com"});
      expectAPIError(res, {status: 403, title: "Sharing is not enabled"});
      const list = await agent.get("/document-links").expect(200);
      expect(list.body.data).toHaveLength(0);
    });
  });

  describe("share", () => {
    it("creates a link, normalizes the email, and hides digests", async () => {
      const res = await share();
      expect(res.status).toBe(201);
      const {link, url} = res.body.data;
      expect(url.startsWith(`${APP_BASE_URL}/share/`)).toBe(true);
      expect(tokenFromUrl(url).length).toBeGreaterThanOrEqual(43);
      expect(link.recipientEmail).toBe("r@example.com");
      expect(link.kind).toBe("share");
      expect(link.fileName).toBe("note.txt");
      expect(Object.keys(link).sort()).toEqual(
        [
          "_id",
          "kind",
          "fileName",
          "recipientEmail",
          "note",
          "status",
          "expiresAt",
          "maxDownloads",
          "downloadCount",
          "maxFiles",
          "filesReceived",
          "created",
          "revokedAt",
        ].sort()
      );
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain("tokenDigest");
      expect(serialized).not.toContain("codeDigest");
      expect(serialized).not.toContain("sessionDigest");
      expect(serialized).not.toContain(`users/${ownerId}`);
    });

    it("requires authentication", async () => {
      const res = await supertest(h.app)
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "r@example.com"});
      expectAPIError(res, {status: 401});
    });

    it("answers 404 File not found for a missing file", async () => {
      const res = await share("nope.txt");
      expectAPIError(res, {status: 404, title: "File not found"});
    });

    it("answers 404 when another user shares the owner's key", async () => {
      const adminId = await idOf("admin@example.com");
      await putFile(h.adapter, `users/${adminId}/own.txt`, "mine");
      for (const key of [`users/${ownerId}/note.txt`, `../${ownerId}/note.txt`]) {
        const res = await admin
          .post("/document-links/share")
          .send({key, recipientEmail: "r@example.com"});
        expectAPIError(res, {status: 404, title: "File not found"});
      }
      const list = await admin.get("/document-links").expect(200);
      expect(list.body.data).toHaveLength(0);
      await flushAuditRecorderForTests();
      const AuditEvent = createAuditEventModel(mongoose.connection);
      expect(await AuditEvent.countDocuments({modelName: "DocumentLink"})).toBe(0);
    });

    it("lets an admin share a file in their own folder", async () => {
      const adminId = await idOf("admin@example.com");
      await putFile(h.adapter, `users/${adminId}/own.txt`, "mine");
      const res = await admin
        .post("/document-links/share")
        .send({key: "own.txt", recipientEmail: "r@example.com"});
      expect(res.status).toBe(201);
      expect(res.body.data.link.fileName).toBe("own.txt");
    });

    it("lets an admin share their own file by the path their Documents view shows", async () => {
      const adminId = await idOf("admin@example.com");
      await putFile(h.adapter, `users/${adminId}/own.txt`, "mine");
      const res = await admin
        .post("/document-links/share")
        .send({key: `users/${adminId}/own.txt`, recipientEmail: "r@example.com"});
      expect(res.status).toBe(201);
      expect(res.body.data.link.fileName).toBe("own.txt");
      const saved = await DocumentLink.findById(res.body.data.link._id).lean();
      expect(saved?.storageKey).toBe(`users/${adminId}/own.txt`);
    });

    it("answers 404 for an admin's file outside their own folder (D5)", async () => {
      await putFile(h.adapter, "root.txt", "at the prefix root");
      const res = await admin
        .post("/document-links/share")
        .send({key: "root.txt", recipientEmail: "r@example.com"});
      expectAPIError(res, {status: 404, title: "File not found"});
    });

    it("does not read a non-admin's key through the admin folder alias", async () => {
      const res = await share(`users/${ownerId}/note.txt`);
      expectAPIError(res, {status: 404, title: "File not found"});
    });

    it("answers 503 Audit log unavailable and saves no link without AuditApp", async () => {
      resetAuditRecorderForTests();
      if (mongoose.connection.models.TerrenoAuditEvent) {
        mongoose.connection.deleteModel("TerrenoAuditEvent");
      }
      const noAudit = buildApp({withAudit: false});
      await putFile(noAudit.adapter, `users/${ownerId}/note.txt`, "hello");
      const agent = await authAsUser(noAudit.app, "notAdmin");
      const res = await agent
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "r@example.com"});
      expectAPIError(res, {status: 503, title: "Audit log unavailable"});
      const list = await agent.get("/document-links").expect(200);
      expect(list.body.data).toHaveLength(0);
    });
  });

  describe("recipient flow", () => {
    it("answers 400, not 500, for a malformed anonymous access body", async () => {
      const empty = await supertest(h.app).post("/document-links/access/status").send({});
      expect(empty.status).toBe(400);
      const long = await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token: "x".repeat(201)});
      expect(long.status).toBe(400);
    });

    it("status, start, verify and download return the exact bytes", async () => {
      const created = await share();
      const token = tokenFromUrl(created.body.data.url);

      const status = await supertest(h.app).post("/document-links/access/status").send({token});
      expect(status.status).toBe(200);
      expect(status.body.data).toEqual({kind: "share", status: "active"});

      const start = await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token});
      expect(start.status).toBe(202);
      expect(start.body.data).toEqual({sent: true});
      expect(h.mails).toHaveLength(1);
      expect(h.mails[0].to).toBe("r@example.com");
      expect(h.mails[0].text).toMatch(/\b\d{6}\b/);

      const verify = await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code: lastCode(h.mails), email: "r@example.com", token});
      expect(verify.status).toBe(200);
      expect(typeof verify.body.data.session).toBe("string");
      expect(verify.body.data.sessionExpiresAt).toBeDefined();
      expect(verify.body.data.link.fileName).toBe("note.txt");
      expect(verify.body.data.link.size).toBe(5);
      expect(verify.body.data.link.contentType).toBe("text/plain");

      const dl = await downloadBytes(h.app, verify.body.data.session);
      expect(dl.status).toBe(200);
      expect(dl.body).toBe("hello");
      expect(dl.headers["content-type"]).toContain("text/plain");
      expect(dl.headers["content-disposition"]).toBe("attachment; filename*=UTF-8''note.txt");
      expect(dl.headers["cache-control"]).toBe("no-store");
      expect(dl.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("unknown token status answers 404 Link not found", async () => {
      const res = await supertest(h.app)
        .post("/document-links/access/status")
        .send({token: "not-a-real-token"});
      expectAPIError(res, {status: 404, title: "Link not found"});
    });

    it("start with a different email answers 202 and sends no mail", async () => {
      const created = await share();
      const res = await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "someone-else@example.com", token: tokenFromUrl(created.body.data.url)});
      expect(res.status).toBe(202);
      expect(res.body.data).toEqual({sent: true});
      expect(h.mails).toHaveLength(0);
    });

    it("verify with a wrong code answers 400 Invalid code", async () => {
      const created = await share();
      const token = tokenFromUrl(created.body.data.url);
      await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token})
        .expect(202);
      const res = await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code: wrongCodeFor(lastCode(h.mails)), email: "r@example.com", token});
      expectAPIError(res, {status: 400, title: "Invalid code"});
    });

    it("download without a session, or with a made-up one, answers 401", async () => {
      expect((await downloadBytes(h.app, undefined)).status).toBe(401);
      expect((await downloadBytes(h.app, "made-up-session")).status).toBe(401);
    });

    it("RFC 5987-encodes the file name in Content-Disposition", async () => {
      await putFile(h.adapter, `users/${ownerId}/résumé "final".pdf`, "pdf", "application/pdf");
      const created = await share('résumé "final".pdf');
      expect(created.status).toBe(201);
      const {session} = await startAndVerify(h, tokenFromUrl(created.body.data.url));
      const dl = await downloadBytes(h.app, session);
      expect(dl.status).toBe(200);
      const disposition = dl.headers["content-disposition"] as string;
      expect(disposition).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf");
      expect(disposition).not.toContain('"');
    });

    it("keeps the token, code and session out of every request URL", async () => {
      const created = await share();
      const token = tokenFromUrl(created.body.data.url);
      const {session} = await startAndVerify(h, token);
      const code = lastCode(h.mails);
      await downloadBytes(h.app, session).expect(200);
      for (const url of h.requestUrls) {
        expect(url).not.toContain(token);
        expect(url).not.toContain(session);
        expect(url).not.toContain(`code=${code}`);
      }
    });
  });

  describe("owner list and read", () => {
    it("lists only the owner's links and hides them from other users", async () => {
      const created = await share();
      const id = created.body.data.link._id;

      const mine = await owner.get("/document-links").expect(200);
      expect(mine.body.data.map((link: {_id: string}) => link._id)).toEqual([id]);

      const theirs = await admin.get("/document-links").expect(200);
      expect(theirs.body.data).toHaveLength(0);

      const read = await admin.get(`/document-links/${id}`);
      expectAPIError(read, {status: 404});
      await owner.get(`/document-links/${id}`).expect(200);
    });

    it("answers 405 for plain create, update and delete", async () => {
      const created = await share();
      const id = created.body.data.link._id;
      await owner.post("/document-links").send({}).expect(405);
      await owner.patch(`/document-links/${id}`).send({note: "x"}).expect(405);
      await owner.delete(`/document-links/${id}`).expect(405);
    });
  });

  describe("audit trail", () => {
    it("writes created, opened, codeSent, verified, downloaded in order with allowlisted fields", async () => {
      const created = await share();
      const linkId = created.body.data.link._id;
      const token = tokenFromUrl(created.body.data.url);
      await supertest(h.app).post("/document-links/access/status").send({token}).expect(200);
      const {session} = await startAndVerify(h, token);
      const code = lastCode(h.mails);
      await downloadBytes(h.app, session).expect(200);
      await flushAuditRecorderForTests();

      const AuditEvent = createAuditEventModel(mongoose.connection);
      const rows = await AuditEvent.find({modelName: "DocumentLink", recordId: linkId}).sort({
        _id: 1,
      });
      expect(rows.map((row) => row.after?.shareAction)).toEqual([
        "created",
        "opened",
        "codeSent",
        "verified",
        "downloaded",
      ]);
      for (const row of rows) {
        expect(row.source).toBe("share");
        for (const key of Object.keys(row.after ?? {})) {
          expect(ALLOWED_AUDIT_KEYS).toContain(key);
        }
        expect(row.after?.recipientEmail).toBe("r@example.com");
        expect(row.after?.ip).toBeDefined();
        expect(row.after?.userAgent).toBeDefined();
        const serialized = JSON.stringify(row.toJSON());
        expect(serialized).not.toContain(token);
        expect(serialized).not.toContain(session);
        expect(serialized).not.toContain(code);
        expect(serialized).not.toMatch(/digest/i);
      }
    });

    it("answers 503, sends no bytes and leaves downloadCount unchanged when the audit insert fails", async () => {
      const created = await share();
      const linkId = created.body.data.link._id;
      const token = tokenFromUrl(created.body.data.url);
      const {session} = await startAndVerify(h, token);
      await flushAuditRecorderForTests();

      const AuditEvent = createAuditEventModel(mongoose.connection);
      const failure = new Error("audit write failed");
      const spies = [
        spyOn(AuditEvent, "create").mockRejectedValue(failure),
        spyOn(AuditEvent, "insertMany").mockRejectedValue(failure),
        spyOn(AuditEvent.prototype, "save").mockRejectedValue(failure),
      ];
      let dl: supertest.Response;
      try {
        dl = await downloadBytes(h.app, session);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expectAPIError(dl, {status: 503, title: "Audit log unavailable"});
      expect(String(dl.body)).not.toContain("hello");

      const read = await owner.get(`/document-links/${linkId}`).expect(200);
      expect(read.body.data.downloadCount).toBe(0);
    });
  });
  describe("download hardening", () => {
    const sharedToken = async (): Promise<{linkId: string; token: string}> => {
      const res = await share("note.txt", "r@example.com");
      expect(res.status).toBe(201);
      return {linkId: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
    };

    it("refuses a download on a session issued before the link was locked", async () => {
      const {linkId, token} = await sharedToken();
      const {session} = await startAndVerify(h, token);
      await mongoose.connection
        .collection("documentlinks")
        .updateOne({_id: new mongoose.Types.ObjectId(linkId)}, {$set: {lockedAt: new Date()}});
      await downloadBytes(h.app, session).expect(410);
    });

    it("does not serve a file replaced after it was shared", async () => {
      const {token} = await sharedToken();
      const {session} = await startAndVerify(h, token);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await putFile(h.adapter, `users/${ownerId}/note.txt`, "a different file");
      const res = await downloadBytes(h.app, session);
      expect(res.status).toBe(410);
      expect(JSON.stringify(res.body)).not.toContain("a different file");
    });

    it("answers a provider failure when sharing with a generic 500 that keeps the path out of logs", async () => {
      const head = spyOn(h.adapter, "head").mockRejectedValue(
        new Error("quota exceeded for users/u1/secret-diagnosis.pdf")
      );
      const error = spyOn(logger, "error");
      const res = await share("note.txt", "r@example.com");
      head.mockRestore();
      const logged = JSON.stringify(error.mock.calls);
      error.mockRestore();
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("secret-diagnosis");
      expect(logged).not.toContain("secret-diagnosis");
    });

    it("answers a provider failure on an owner replacement with a generic 500 that keeps the path out of logs", async () => {
      await share("note.txt", "r@example.com");
      const head = spyOn(h.adapter, "head").mockRejectedValue(
        new Error("quota exceeded for users/u1/secret-diagnosis.pdf")
      );
      const error = spyOn(logger, "error");
      const res = await owner
        .post("/documents")
        .attach("file", Buffer.from("new"), {contentType: "text/plain", filename: "note.txt"});
      head.mockRestore();
      const logged = JSON.stringify(error.mock.calls);
      error.mockRestore();
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("secret-diagnosis");
      expect(logged).not.toContain("secret-diagnosis");
    });

    it("answers a provider failure on verify with a generic 500 that omits the file name", async () => {
      const {token} = await sharedToken();
      await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token})
        .expect(202);
      const head = spyOn(h.adapter, "head").mockRejectedValue(
        new Error("quota exceeded for users/u1/secret-diagnosis.pdf")
      );
      const error = spyOn(logger, "error");
      const res = await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code: lastCode(h.mails), email: "r@example.com", token});
      head.mockRestore();
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("secret-diagnosis");
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret-diagnosis");
      error.mockRestore();
    });

    it("issues no session for a file replaced before verification", async () => {
      const {token} = await sharedToken();
      await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token})
        .expect(202);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await putFile(h.adapter, `users/${ownerId}/note.txt`, "a different file");
      await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code: lastCode(h.mails), email: "r@example.com", token})
        .expect(410);
    });

    it("percent-encodes apostrophes, parentheses and asterisks in the download file name", async () => {
      await putFile(h.adapter, `users/${ownerId}/it's(1)*.txt`, "odd");
      const created = await share("it's(1)*.txt", "r@example.com");
      expect(created.status).toBe(201);
      const {session} = await startAndVerify(h, tokenFromUrl(created.body.data.url));
      const dl = await downloadBytes(h.app, session).expect(200);
      expect(dl.headers["content-disposition"]).toBe(
        "attachment; filename*=UTF-8''it%27s%281%29%2A.txt"
      );
    });

    it("answers 404 File not found and returns the use when the shared file was deleted", async () => {
      const {linkId, token} = await sharedToken();
      const {session} = await startAndVerify(h, token);
      await h.adapter.delete({key: `users/${ownerId}/note.txt`});
      const res = await downloadBytes(h.app, session);
      expectAPIError(res, {status: 404, title: "File not found"});
      const read = await owner.get(`/document-links/${linkId}`).expect(200);
      expect(read.body.data.downloadCount).toBe(0);
    });

    it("answers a provider failure on download with a generic 500 that keeps the path out of logs", async () => {
      const {linkId, token} = await sharedToken();
      const {session} = await startAndVerify(h, token);
      const head = spyOn(h.adapter, "head").mockRejectedValue(
        new Error("quota exceeded for users/u1/secret-diagnosis.pdf")
      );
      const error = spyOn(logger, "error");
      const res = await downloadBytes(h.app, session);
      head.mockRestore();
      const logged = JSON.stringify(error.mock.calls);
      error.mockRestore();
      expectAPIError(res, {status: 500, title: "Failed to access file"});
      expect(logged).not.toContain("secret-diagnosis");
      const read = await owner.get(`/document-links/${linkId}`).expect(200);
      expect(read.body.data.downloadCount).toBe(0);
    });

    it("sends no bytes and keeps the path out of logs when the read stream fails", async () => {
      const {linkId, token} = await sharedToken();
      const {session} = await startAndVerify(h, token);
      const stream = spyOn(h.adapter, "createReadStream").mockImplementation(
        () =>
          new Readable({
            read(): void {
              this.destroy(new Error("read failed for users/u1/secret-diagnosis.pdf"));
            },
          })
      );
      const error = spyOn(logger, "error");
      // `pipeline` destroys the response when the source fails, so the client sees the
      // connection drop rather than the 500 body the handler tries to send afterwards.
      const outcome = await downloadBytes(h.app, session).then(
        (res) => `status ${res.status}`,
        (failure: Error) => failure.message
      );
      stream.mockRestore();
      const logged = JSON.stringify(error.mock.calls);
      error.mockRestore();
      expect(outcome).toBe("socket hang up");
      expect(logged).toContain("Document link stream failed");
      expect(logged).not.toContain("secret-diagnosis");
      // Current behaviour: the use claimed before streaming is not returned when the stream
      // fails, so this failed transfer spends the link's only download.
      const read = await owner.get(`/document-links/${linkId}`).expect(200);
      expect(read.body.data.downloadCount).toBe(1);
    });

    it("issues one session when two verifications of the same code race", async () => {
      const {token} = await sharedToken();
      await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token})
        .expect(202);
      const code = lastCode(h.mails);
      const results = await Promise.all(
        [0, 1].map(() =>
          supertest(h.app)
            .post("/document-links/access/verify")
            .send({code, email: "r@example.com", token})
        )
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    });

    it("answers start with the same 202 when the mail fails, and keeps the resend budget", async () => {
      const failing = buildApp({
        sharing: {
          sendMail: async () => {
            throw new Error("mail down");
          },
        },
      });
      const agent = await authAsUser(failing.app, "notAdmin");
      await putFile(failing.adapter, `users/${ownerId}/note.txt`, "hello");
      const created = await agent
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "r@example.com"})
        .expect(201);
      const token = tokenFromUrl(created.body.data.url);
      for (let i = 0; i < 7; i += 1) {
        const res = await supertest(failing.app)
          .post("/document-links/access/start")
          .send({email: "r@example.com", token});
        expect(res.status).toBe(202);
        expect(res.body).toEqual({data: {sent: true}});
      }
      const stored = await mongoose.connection
        .collection("documentlinks")
        .findOne({_id: new mongoose.Types.ObjectId(created.body.data.link._id)});
      expect(stored?.codesSentAt).toHaveLength(0);
    });
  });
});
