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

describe("document links: revoke", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;
  let other: Awaited<ReturnType<typeof authAsUser>>;

  const shareOk = async (key = "note.txt"): Promise<{id: string; token: string}> => {
    const res = await owner
      .post("/document-links/share")
      .send({key, recipientEmail: "r@example.com"});
    expect(res.status).toBe(201);
    return {id: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
  };

  const auditRows = async (
    linkId: string,
    shareAction: string
  ): Promise<Array<{actorId?: unknown; after?: Record<string, unknown>}>> => {
    await flushAuditRecorderForTests();
    const AuditEvent = createAuditEventModel(mongoose.connection);
    const rows = await AuditEvent.find({modelName: "DocumentLink", recordId: linkId});
    return rows.filter((row) => row.after?.shareAction === shareAction);
  };

  const put = async (key: string): Promise<void> => {
    await h.adapter.put({
      body: Buffer.from("hello"),
      contentType: "text/plain",
      key: `users/${ownerId}/${key}`,
    });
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
    await put("note.txt");
    owner = await authAsUser(h.app, "notAdmin");
    other = await authAsUser(h.app, "admin");
  });

  afterEach(() => {
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  describe("POST /document-links/:id/revoke", () => {
    it("revokes the link, and a session issued before it answers 410 Link revoked", async () => {
      const {id, token} = await shareOk();
      const session = await verifySession(h, token);
      await downloadBytes(h.app, session).expect(200);

      const res = await owner.post(`/document-links/${id}/revoke`).expect(200);
      expect(res.body.data.status).toBe("revoked");
      expect(res.body.data.revokedAt).toBeTruthy();

      const after = await downloadBytes(h.app, session);
      expectAPIError(after, {status: 410, title: "Link revoked"});
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.status).toBe("revoked");
    });

    it("stops a link that nobody has opened yet from starting a code", async () => {
      const {id, token} = await shareOk();
      await owner.post(`/document-links/${id}/revoke`).expect(200);
      const res = await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "r@example.com", token});
      expect(res.status).toBe(410);
      expect(h.mails).toHaveLength(0);
    });

    it("answers 200 unchanged when the link is already revoked, with one audit row", async () => {
      const {id} = await shareOk();
      const first = await owner.post(`/document-links/${id}/revoke`).expect(200);
      const second = await owner.post(`/document-links/${id}/revoke`).expect(200);
      expect(second.body.data.status).toBe("revoked");
      expect(second.body.data.revokedAt).toBe(first.body.data.revokedAt);
      expect(await auditRows(id, "revoked")).toHaveLength(1);
    });

    it("writes one revoked audit row with actorId set to the owner", async () => {
      const {id} = await shareOk();
      await owner.post(`/document-links/${id}/revoke`).expect(200);
      const rows = await auditRows(id, "revoked");
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.actorId)).toBe(ownerId);
    });

    it("answers 404 to another user and leaves the link active", async () => {
      const {id, token} = await shareOk();
      const res = await other.post(`/document-links/${id}/revoke`);
      expectAPIError(res, {status: 404});
      const session = await verifySession(h, token);
      await downloadBytes(h.app, session).expect(200);
      expect(await auditRows(id, "revoked")).toHaveLength(0);
    });

    it("answers 404 for an id that does not exist", async () => {
      const res = await owner.post(`/document-links/${new mongoose.Types.ObjectId()}/revoke`);
      expectAPIError(res, {status: 404});
    });

    it("answers 401 without a token", async () => {
      const {id} = await shareOk();
      const res = await supertest(h.app).post(`/document-links/${id}/revoke`);
      expectAPIError(res, {status: 401});
    });
  });

  describe("deleting a file", () => {
    it("revokes every link to the key, one revoked row each with reason fileDeleted", async () => {
      await put("keep.txt");
      const keep = await shareOk("keep.txt");
      const a = await shareOk("note.txt");
      const b = await shareOk("note.txt");
      await owner.delete("/documents/note.txt").expect(200);
      const kept = await owner.get(`/document-links/${keep.id}`).expect(200);
      expect(kept.body.data.status).toBe("active");

      for (const {id} of [a, b]) {
        const read = await owner.get(`/document-links/${id}`).expect(200);
        expect(read.body.data.status).toBe("revoked");
        const rows = await auditRows(id, "revoked");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.after?.reason).toBe("fileDeleted");
      }
    });

    it("blocks a session issued before the delete with 410 Link revoked", async () => {
      const {token} = await shareOk("note.txt");
      const session = await verifySession(h, token);
      await owner.delete("/documents/note.txt").expect(200);
      const res = await downloadBytes(h.app, session);
      expectAPIError(res, {status: 410, title: "Link revoked"});
    });
  });

  describe("replacing a file", () => {
    it("revokes every link to the key, one revoked row each with reason fileReplaced", async () => {
      const {id, token} = await shareOk("note.txt");
      await put("other.txt");
      const other = await shareOk("other.txt");
      await owner
        .post("/documents")
        .attach("file", Buffer.from("new bytes"), {contentType: "text/plain", filename: "note.txt"})
        .expect(200);

      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.status).toBe("revoked");
      const rows = await auditRows(id, "revoked");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.after?.reason).toBe("fileReplaced");
      const status = await supertest(h.app).post("/document-links/access/status").send({token});
      expect(status.body.data.status).toBe("revoked");

      const kept = await owner.get(`/document-links/${other.id}`).expect(200);
      expect(kept.body.data.status).toBe("active");
    });

    it("leaves links alone when an upload creates a new key", async () => {
      const {id} = await shareOk("note.txt");
      await owner
        .post("/documents")
        .attach("file", Buffer.from("x"), {contentType: "text/plain", filename: "fresh.txt"})
        .expect(200);
      expect(await auditRows(id, "revoked")).toHaveLength(0);
    });
  });

  describe("deleting a folder", () => {
    const seed = async (): Promise<{inside: string; sibling: string}> => {
      await put("reports/a.txt");
      await put("reports2/x.txt");
      const inside = (await shareOk("reports/a.txt")).id;
      const sibling = (await shareOk("reports2/x.txt")).id;
      return {inside, sibling};
    };

    for (const suffix of ["", "/"]) {
      it(`deletes and revokes only keys under reports/ (path reports${suffix})`, async () => {
        const {inside, sibling} = await seed();
        await owner.delete(`/documents/folder/reports${suffix}`).expect(200);

        expect(await h.adapter.head({key: `users/${ownerId}/reports/a.txt`})).toBeNull();
        expect(await h.adapter.head({key: `users/${ownerId}/reports2/x.txt`})).not.toBeNull();

        const gone = await owner.get(`/document-links/${inside}`).expect(200);
        expect(gone.body.data.status).toBe("revoked");
        const rows = await auditRows(inside, "revoked");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.after?.reason).toBe("fileDeleted");

        const kept = await owner.get(`/document-links/${sibling}`).expect(200);
        expect(kept.body.data.status).toBe("active");
        expect(await auditRows(sibling, "revoked")).toHaveLength(0);
      });
    }
  });
});
