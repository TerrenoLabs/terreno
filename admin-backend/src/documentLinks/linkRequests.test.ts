import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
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

import {DocumentStorageApp, type DocumentStorageOptions} from "../documentStorageApp";
import {png} from "../tests/imageFixtures";
import {DocumentLink} from "./documentLinkModel";

type Mail = {to: string; subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";
const MAX_FILE_SIZE = 1000;
const NOW = DateTime.fromISO("2026-12-17T12:00:00.000Z");

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
}

const buildApp = (extra: Partial<DocumentStorageOptions> = {}): Harness => {
  const adapter = new MemoryStorageAdapter();
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  new AuditApp().register(app);
  new DocumentStorageApp({
    access: "authenticated",
    adapter,
    maxFileSize: MAX_FILE_SIZE,
    sharing: {
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail: async (mail: Mail): Promise<void> => {
        mails.push(mail);
      },
    },
    ...extra,
  }).register(app);
  app.use(apiUnauthorizedMiddleware);
  app.use(apiErrorMiddleware);
  return {adapter, app, mails};
};

const lastCode = (mails: Mail[]): string => {
  const match = mails[mails.length - 1]?.text.match(/\b(\d{6})\b/);
  return match?.[1] ?? "";
};

const tokenFromUrl = (url: string): string => url.slice(`${APP_BASE_URL}/upload/`.length);

const verifySession = async (h: Harness, token: string): Promise<string> => {
  await supertest(h.app)
    .post("/document-links/access/start")
    .send({email: "family@example.com", token})
    .expect(202);
  const res = await supertest(h.app)
    .post("/document-links/access/verify")
    .send({code: lastCode(h.mails), email: "family@example.com", token})
    .expect(200);
  return res.body.data.session;
};

const uploadFile = (
  app: express.Application,
  session: string | null,
  name: string,
  body: Buffer | string,
  contentType = "application/pdf"
): supertest.Test => {
  const bytes = Buffer.from(body);
  const withHeader =
    contentType === "application/pdf" && !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
      ? Buffer.concat([Buffer.from("%PDF-"), bytes])
      : bytes;
  const req = supertest(app)
    .post("/documents/links/upload")
    .attach("file", withHeader, {contentType, filename: name});
  return session ? req.set("Authorization", `DocumentLink ${session}`) : req;
};

describe("document links: request links", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;

  const request = async (extra: Record<string, unknown> = {}): Promise<supertest.Response> => {
    return owner
      .post("/document-links/request")
      .send({recipientEmail: "family@example.com", ...extra});
  };

  const requestOk = async (
    extra: Record<string, unknown> = {}
  ): Promise<{id: string; token: string; session: string}> => {
    const res = await request(extra);
    expect(res.status).toBe(201);
    const token = tokenFromUrl(res.body.data.url);
    return {id: res.body.data.link._id, session: await verifySession(h, token), token};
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

  const keysUnder = async (prefix: string): Promise<string[]> => {
    const {objects} = await h.adapter.list({prefix});
    return objects.map((object) => object.key).sort();
  };

  const setup = async (extra: Partial<DocumentStorageOptions> = {}): Promise<void> => {
    h = buildApp(extra);
    const user = await UserModel.findOne({email: "notAdmin@example.com"});
    ownerId = String(user?._id);
    owner = await authAsUser(h.app, "notAdmin");
  };

  beforeEach(async () => {
    await setupDb();
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
    await mongoose.connection.collection("auditevents").deleteMany({});
    await setup();
  });

  afterEach(() => {
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  describe("POST /document-links/request", () => {
    it("creates a request link with the /upload/<token> url and defaults", async () => {
      freezeTime(NOW);
      const res = await request({note: "Please send the signed form"});
      expect(res.status).toBe(201);
      const {link, url} = res.body.data;
      expect(url.startsWith(`${APP_BASE_URL}/upload/`)).toBe(true);
      expect(link.kind).toBe("request");
      expect(link.maxFiles).toBe(10);
      expect(link.filesReceived).toBe(0);
      expect(link.status).toBe("active");
      expect(DateTime.fromISO(link.expiresAt).toMillis()).toBe(NOW.plus({hours: 168}).toMillis());
    });

    it("rejects maxFiles of 0, 21 and 1.5 with 400, and accepts 1 and 20", async () => {
      for (const maxFiles of [0, 21, 1.5]) {
        expectAPIError(await request({maxFiles}), {status: 400});
      }
      expect((await request({maxFiles: 1})).status).toBe(201);
      expect((await request({maxFiles: 20})).status).toBe(201);
    });

    it("rejects a missing or malformed recipientEmail with 400", async () => {
      expectAPIError(await owner.post("/document-links/request").send({}), {status: 400});
      expectAPIError(await request({recipientEmail: "not-an-email"}), {status: 400});
    });

    it("requires a signed-in owner", async () => {
      const res = await supertest(h.app)
        .post("/document-links/request")
        .send({recipientEmail: "family@example.com"});
      expectAPIError(res, {status: 401});
    });

    it("emails the link when sendEmail is true", async () => {
      const res = await request({sendEmail: true});
      expect(res.status).toBe(201);
      expect(h.mails).toHaveLength(1);
      expect(h.mails[0].to).toBe("family@example.com");
      expect(h.mails[0].text).toContain(res.body.data.url);
    });
  });

  describe("verify on a request link", () => {
    it("returns senderName, note, expiresAt and filesLeft", async () => {
      freezeTime(NOW);
      const res = await request({maxFiles: 3, note: "Insurance card, front and back"});
      const token = tokenFromUrl(res.body.data.url);
      await supertest(h.app)
        .post("/document-links/access/start")
        .send({email: "family@example.com", token})
        .expect(202);
      const verified = await supertest(h.app)
        .post("/document-links/access/verify")
        .send({code: lastCode(h.mails), email: "family@example.com", token})
        .expect(200);
      const {link} = verified.body.data;
      expect(typeof link.senderName).toBe("string");
      expect(link.senderName.length).toBeGreaterThan(0);
      expect(link.note).toBe("Insurance card, front and back");
      expect(DateTime.fromISO(link.expiresAt).toMillis()).toBe(NOW.plus({hours: 168}).toMillis());
      expect(link.filesLeft).toBe(3);
    });
  });

  describe("POST /documents/links/upload", () => {
    it("stores the file under requests/<date>-<id suffix>/ in the owner's folder and lists it", async () => {
      freezeTime(NOW);
      const {id, session} = await requestOk();
      const res = await uploadFile(h.app, session, "form.pdf", "%PDF-1.4\n");
      expect(res.status).toBe(201);
      expect(res.body.data).toEqual({name: "form.pdf", size: 9});

      const folder = `users/${ownerId}/requests/2026-12-17-${id.slice(-6)}/`;
      expect(await keysUnder(`users/${ownerId}/`)).toEqual([`${folder}form.pdf`]);
      const stored = await h.adapter.get({key: `${folder}form.pdf`});
      expect(stored.toString("utf8")).toBe("%PDF-1.4\n");

      const root = await owner.get("/documents/?prefix=requests/").expect(200);
      expect(root.body.folders).toEqual([`requests/2026-12-17-${id.slice(-6)}/`]);
      const inFolder = await owner
        .get(`/documents/?prefix=requests/2026-12-17-${id.slice(-6)}/`)
        .expect(200);
      expect(inFolder.body.files.map((file: {name: string}) => file.name)).toEqual(["form.pdf"]);

      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.filesReceived).toBe(1);
    });

    it("keeps the recipient's email out of the stored key", async () => {
      const {session} = await requestOk();
      await uploadFile(h.app, session, "form.pdf", "x").expect(201);
      for (const key of await keysUnder("")) {
        expect(key).not.toContain("family");
        expect(key).not.toContain("example.com");
      }
    });

    it("writes one fileReceived audit row with after.fileName", async () => {
      const {id, session} = await requestOk();
      await uploadFile(h.app, session, "form.pdf", "x").expect(201);
      const rows = await auditRows(id, "fileReceived");
      expect(rows).toHaveLength(1);
      expect(rows[0].after?.fileName).toBe("form.pdf");
    });

    it("keeps both files when two uploads with one name race", async () => {
      const {session} = await requestOk();
      const [a, b] = await Promise.all([
        uploadFile(h.app, session, "same.pdf", "first body"),
        uploadFile(h.app, session, "same.pdf", "second body"),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect([a.body.data.name, b.body.data.name].sort()).toEqual(["same (2).pdf", "same.pdf"]);
      const keys = await keysUnder(`users/${ownerId}/requests/`);
      expect(keys).toHaveLength(2);
    });

    it("names a repeated file form (2).pdf", async () => {
      const {id, session} = await requestOk();
      const first = await uploadFile(h.app, session, "form.pdf", "one");
      const second = await uploadFile(h.app, session, "form.pdf", "two");
      expect(first.body.data.name).toBe("form.pdf");
      expect(second.status).toBe(201);
      expect(second.body.data.name).toBe("form (2).pdf");
      const keys = await keysUnder(`users/${ownerId}/requests/`);
      expect(keys.map((key) => key.split("/").pop())).toEqual(["form (2).pdf", "form.pdf"]);
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.filesReceived).toBe(2);
    });

    it("answers 410 Link already used on the third upload with maxFiles 2", async () => {
      const {id, session} = await requestOk({maxFiles: 2});
      await uploadFile(h.app, session, "a.pdf", "a").expect(201);
      await uploadFile(h.app, session, "b.pdf", "b").expect(201);
      const third = await uploadFile(h.app, session, "c.pdf", "c");
      expectAPIError(third, {status: 410, title: "Link already used"});
      expect(await keysUnder(`users/${ownerId}/`)).toHaveLength(2);
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.status).toBe("used");
      expect(read.body.data.filesReceived).toBe(2);
    });

    it("rejects a file over the size limit with 413 and stores nothing", async () => {
      const {id, session} = await requestOk();
      const res = await uploadFile(h.app, session, "big.pdf", Buffer.alloc(MAX_FILE_SIZE + 1, 1));
      expect(res.status).toBe(413);
      expect(await keysUnder("")).toHaveLength(0);
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.filesReceived).toBe(0);
    });

    it("rejects a type outside the owner-upload list with 400 and stores nothing", async () => {
      const {session} = await requestOk();
      const res = await uploadFile(h.app, session, "run.exe", "MZ", "application/x-msdownload");
      expectAPIError(res, {status: 400, title: "File type not allowed"});
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("answers 400 when no file is attached", async () => {
      const {session} = await requestOk();
      const res = await supertest(h.app)
        .post("/documents/links/upload")
        .set("Authorization", `DocumentLink ${session}`);
      expect(res.status).toBe(400);
    });

    it("never overwrites an object already at the name", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      await h.adapter.put({
        body: Buffer.from("owner placed"),
        contentType: "application/pdf",
        key: `${link?.storageKey}form.pdf`,
      });
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expect(res.status).toBe(201);
      expect(res.body.data.name).toBe("form (2).pdf");
      const kept = await h.adapter.head({key: `${link?.storageKey}form.pdf`});
      expect(kept?.size).toBe(Buffer.from("owner placed").length);
    });

    it("moves to the next name when a concurrent writer takes the key mid-upload", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      const adapter = h.adapter;
      let calls = 0;
      const putCreateOnly = async (args: {
        body: Buffer;
        contentType?: string;
        key: string;
      }): Promise<void> => {
        calls += 1;
        if (calls === 1) {
          await adapter.put({body: Buffer.from("owner won"), key: args.key});
          throw Object.assign(new Error("exists"), {code: "EEXIST"});
        }
        await adapter.put(args);
      };
      Object.assign(adapter, {putCreateOnly});
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expect(res.status).toBe(201);
      expect(res.body.data.name).toBe("form (2).pdf");
      const owner1 = await adapter.get({key: `${link?.storageKey}form.pdf`});
      expect(owner1.toString()).toBe("owner won");
      expect(await adapter.head({key: `${link?.storageKey}form (2).pdf`})).not.toBeNull();
    });

    it("refuses to issue a request link when the adapter has no create-only write", async () => {
      const before = await DocumentLink.countDocuments({kind: "request"});
      Object.assign(h.adapter, {putCreateOnly: undefined});
      const res = await request();
      expect(res.status).toBe(400);
      expect(await DocumentLink.countDocuments({kind: "request"})).toBe(before);
    });

    it("refuses an adapter with no create-only write and stores nothing", async () => {
      const {session} = await requestOk();
      Object.assign(h.adapter, {putCreateOnly: undefined});
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expect(res.status).toBe(500);
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("leaves an owner's replacement in place when the audit write fails after publishing", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      const key = `${link?.storageKey}form.pdf`;
      const AuditEvent = createAuditEventModel(mongoose.connection);
      const failure = new Error("audit write failed");
      const replaceThenFail = async (): Promise<never> => {
        await h.adapter.put({body: Buffer.from("owner replacement bytes"), key});
        throw failure;
      };
      const spies = [
        spyOn(AuditEvent, "create").mockImplementation(replaceThenFail),
        spyOn(AuditEvent, "insertMany").mockImplementation(replaceThenFail),
        spyOn(AuditEvent.prototype, "save").mockImplementation(replaceThenFail),
      ];
      let res: supertest.Response;
      try {
        res = await uploadFile(h.app, session, "form.pdf", "x");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expect(res.status).toBe(503);
      expect((await h.adapter.get({key})).toString()).toBe("owner replacement bytes");
    });

    it("leaves a same-size owner replacement in place when the audit write fails", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      const key = `${link?.storageKey}form.pdf`;
      const AuditEvent = createAuditEventModel(mongoose.connection);
      const replaceThenFail = async (): Promise<never> => {
        await h.adapter.put({body: Buffer.from("y"), key});
        throw new Error("audit write failed");
      };
      const spies = [
        spyOn(AuditEvent, "create").mockImplementation(replaceThenFail),
        spyOn(AuditEvent, "insertMany").mockImplementation(replaceThenFail),
        spyOn(AuditEvent.prototype, "save").mockImplementation(replaceThenFail),
      ];
      try {
        await uploadFile(h.app, session, "form.pdf", "x");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expect((await h.adapter.get({key})).toString()).toBe("y");
    });

    it("removes its own object when the audit write fails and nobody replaced it", async () => {
      const {session} = await requestOk();
      const AuditEvent = createAuditEventModel(mongoose.connection);
      const failure = new Error("audit write failed");
      const spies = [
        spyOn(AuditEvent, "create").mockRejectedValue(failure),
        spyOn(AuditEvent, "insertMany").mockRejectedValue(failure),
        spyOn(AuditEvent.prototype, "save").mockRejectedValue(failure),
      ];
      let res: supertest.Response;
      try {
        res = await uploadFile(h.app, session, "form.pdf", "x");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expect(res.status).toBe(503);
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("hides a provider error that quotes a file name from the response", async () => {
      const {session} = await requestOk();
      const put = spyOn(h.adapter, "put").mockRejectedValueOnce(
        new Error("EACCES /secret/patient-jane-doe.pdf")
      );
      const failed = await uploadFile(h.app, session, "form.pdf", "x");
      put.mockRestore();
      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed.body)).not.toContain("patient-jane-doe");
    });

    it("keeps the name reserved and the stored key clean when the write fails", async () => {
      const {id, session} = await requestOk();
      const put = spyOn(h.adapter, "put").mockRejectedValueOnce(new Error("disk full"));
      const failed = await uploadFile(h.app, session, "form.pdf", "x");
      put.mockRestore();
      expect(failed.status).toBe(500);
      const after = await DocumentLink.findById(id);
      expect(after?.filesReceived).toBe(0);
      expect(after?.receivedNames).toContain("form.pdf");
      const retry = await uploadFile(h.app, session, "form.pdf", "x");
      expect(retry.body.data.name).toBe("form (2).pdf");
    });

    it("limits recipient uploads per IP with its own budget", async () => {
      await setup({
        sharing: {
          accessRateLimit: {max: 3},
          appBaseUrl: APP_BASE_URL,
          codeSecret: "test-code-secret",
          sendMail: async (mail: Mail): Promise<void> => {
            h.mails.push(mail);
          },
        },
      });
      const {session} = await requestOk();
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await uploadFile(h.app, session, `f${i}.pdf`, "x")).status);
      }
      expect(statuses.filter((status) => status === 201)).toHaveLength(3);
      expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    });

    it("answers 401 with no session", async () => {
      await requestOk();
      expectAPIError(await uploadFile(h.app, null, "form.pdf", "x"), {status: 401});
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("answers 410 Link expired once the link has expired", async () => {
      const {id, session} = await requestOk();
      await DocumentLink.updateOne(
        {_id: id},
        {expiresAt: DateTime.now().minus({minutes: 1}).toJSDate()}
      );
      expectAPIError(await uploadFile(h.app, session, "form.pdf", "x"), {
        status: 410,
        title: "Link expired",
      });
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("answers 410 Link revoked after the owner revokes", async () => {
      const {id, session} = await requestOk();
      await owner.post(`/document-links/${id}/revoke`).expect(200);
      expectAPIError(await uploadFile(h.app, session, "form.pdf", "x"), {
        status: 410,
        title: "Link revoked",
      });
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("answers 410 Link locked on a locked link", async () => {
      const {id, session} = await requestOk();
      await DocumentLink.updateOne({_id: id}, {lockedAt: new Date()});
      expectAPIError(await uploadFile(h.app, session, "form.pdf", "x"), {
        status: 410,
        title: "Link locked",
      });
      expect(await keysUnder("")).toHaveLength(0);
    });

    describe("content checks", () => {
      const MISMATCH = {status: 400, title: "File content does not match its type"};
      const zipHeader = Buffer.alloc(30);
      zipHeader.set([0x50, 0x4b, 0x03, 0x04], 0);
      zipHeader.writeUInt32LE(4, 18);
      zipHeader.writeUInt16LE("[Content_Types].xml".length, 26);
      const ZIP_DOCX = Buffer.concat([
        zipHeader,
        Buffer.from("[Content_Types].xml"),
        Buffer.alloc(4),
      ]);
      const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

      it("accepts a real PNG declared image/png", async () => {
        const {session} = await requestOk();
        // A whole chunk structure, because image uploads are walked to remove metadata.
        await uploadFile(h.app, session, "p.png", png(), "image/png").expect(201);
      });

      it("accepts a docx-shaped ZIP declared docx", async () => {
        const {session} = await requestOk();
        await uploadFile(h.app, session, "d.docx", ZIP_DOCX, DOCX).expect(201);
      });

      it("answers 400 for text declared application/pdf, storing nothing", async () => {
        const {session} = await requestOk();
        const res = await supertest(h.app)
          .post("/documents/links/upload")
          .set("Authorization", `DocumentLink ${session}`)
          .attach("file", Buffer.from("not a pdf"), {
            contentType: "application/pdf",
            filename: "x.pdf",
          });
        expectAPIError(res, MISMATCH);
        expect(await keysUnder("")).toHaveLength(0);
      });

      it("answers 400 for PNG bytes declared application/pdf", async () => {
        const {session} = await requestOk();
        const res = await supertest(h.app)
          .post("/documents/links/upload")
          .set("Authorization", `DocumentLink ${session}`)
          .attach("file", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
            contentType: "application/pdf",
            filename: "x.pdf",
          });
        expectAPIError(res, MISMATCH);
        expect(await keysUnder("")).toHaveLength(0);
      });

      it("answers 400 for text declared docx", async () => {
        const {session} = await requestOk();
        const res = await uploadFile(h.app, session, "d.docx", "plain text", DOCX);
        expectAPIError(res, MISMATCH);
        expect(await keysUnder("")).toHaveLength(0);
      });

      it("answers 400 for invalid JSON declared application/json", async () => {
        const {session} = await requestOk();
        const res = await uploadFile(h.app, session, "a.json", '{"a":', "application/json");
        expectAPIError(res, MISMATCH);
        expect(await keysUnder("")).toHaveLength(0);
      });

      it("refuses SVG and HTML even when allowedMimeTypes lists them", async () => {
        await setup({allowedMimeTypes: ["image/svg+xml", "text/html"]});
        const {session} = await requestOk();
        const svg = await uploadFile(
          h.app,
          session,
          "a.svg",
          '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
          "image/svg+xml"
        );
        expect(svg.status).toBe(400);
        const html = await uploadFile(
          h.app,
          session,
          "a.html",
          "<html><script>1</script></html>",
          "text/html"
        );
        expect(html.status).toBe(400);
        expect(await keysUnder("")).toHaveLength(0);
      });
    });

    it("answers 400 Wrong link type when a share link is used to upload", async () => {
      await h.adapter.put({
        body: Buffer.from("hello"),
        contentType: "text/plain",
        key: `users/${ownerId}/note.txt`,
      });
      const shared = await owner
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: "family@example.com"})
        .expect(201);
      const session = await verifySession(h, shared.body.data.url.split("/").pop());
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expectAPIError(res, {status: 400, title: "Wrong link type"});
      expect(await keysUnder(`users/${ownerId}/requests/`)).toHaveLength(0);
    });

    it("answers 400 Wrong link type when a request link is used to download", async () => {
      const {session} = await requestOk();
      const res = await supertest(h.app)
        .post("/documents/links/download")
        .set("Authorization", `DocumentLink ${session}`);
      expectAPIError(res, {status: 400, title: "Wrong link type"});
    });
  });

  describe("owner scope and options", () => {
    it("lands an admin's upload under users/<adminId>/requests/, not the prefix root", async () => {
      const admin = await authAsUser(h.app, "admin");
      const adminUser = await UserModel.findOne({email: "admin@example.com"});
      const adminId = String(adminUser?._id);
      const created = await admin
        .post("/document-links/request")
        .send({recipientEmail: "family@example.com"})
        .expect(201);
      const session = await verifySession(h, tokenFromUrl(created.body.data.url));
      await uploadFile(h.app, session, "form.pdf", "x").expect(201);
      const keys = await keysUnder("");
      expect(keys).toHaveLength(1);
      expect(keys[0].startsWith(`users/${adminId}/requests/`)).toBe(true);
      expect(keys[0].endsWith("/form.pdf")).toBe(true);
    });

    it("answers 403 File uploads are disabled when fileUploadsEnabled is false", async () => {
      await setup({fileUploadsEnabled: false});
      const {session} = await requestOk();
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expectAPIError(res, {status: 403, title: "File uploads are disabled"});
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("honors folderPrefix: the file lands under pr-12/users/<ownerId>/requests/", async () => {
      await setup({folderPrefix: "pr-12"});
      const {session} = await requestOk();
      await uploadFile(h.app, session, "form.pdf", "x").expect(201);
      const keys = await keysUnder("");
      expect(keys).toHaveLength(1);
      expect(keys[0].startsWith(`pr-12/users/${ownerId}/requests/`)).toBe(true);
      const root = await owner.get("/documents/?prefix=requests/").expect(200);
      expect(root.body.folders).toHaveLength(1);
    });
  });

  describe("races and cleanup", () => {
    let onUploadGate: (() => Promise<void>) | undefined;

    const setupWithGate = async (): Promise<void> => {
      onUploadGate = undefined;
      await setup({
        fileUploadsEnabled: async (): Promise<boolean> => {
          await onUploadGate?.();
          return true;
        },
      });
    };

    const failAuditWrites = (onWrite: () => Promise<void>): Array<{mockRestore: () => void}> => {
      const AuditEvent = createAuditEventModel(mongoose.connection);
      const fail = async (): Promise<never> => {
        await onWrite();
        throw new Error("audit write failed");
      };
      return [
        spyOn(AuditEvent, "create").mockImplementation(fail),
        spyOn(AuditEvent, "insertMany").mockImplementation(fail),
        spyOn(AuditEvent.prototype, "save").mockImplementation(fail),
      ];
    };

    it("answers 401 Session required when the session ends between the check and the slot claim", async () => {
      await setupWithGate();
      const {id, session} = await requestOk();
      onUploadGate = async (): Promise<void> => {
        await DocumentLink.updateOne(
          {_id: id},
          {sessionExpiresAt: DateTime.now().minus({minutes: 1}).toJSDate()}
        );
      };
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expectAPIError(res, {status: 401, title: "Session required"});
      expect((await DocumentLink.findById(id))?.filesReceived).toBe(0);
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("answers 410 Link already used when another upload takes the last slot first", async () => {
      await setupWithGate();
      const {id, session} = await requestOk({maxFiles: 1});
      onUploadGate = async (): Promise<void> => {
        await DocumentLink.updateOne({_id: id}, {filesReceived: 1});
      };
      const res = await uploadFile(h.app, session, "form.pdf", "x");
      expectAPIError(res, {status: 410, title: "Link already used"});
      expect((await DocumentLink.findById(id))?.filesReceived).toBe(1);
      expect(await keysUnder("")).toHaveLength(0);
    });

    it("leaves a same-size replacement with different bytes when the audit write fails", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      const key = `${link?.storageKey}form.pdf`;
      // uploadFile prefixes "%PDF-", so the stored upload is "%PDF-x": six bytes.
      const spies = failAuditWrites(async () => {
        await h.adapter.put({body: Buffer.from("%PDF-y"), key});
      });
      let res: supertest.Response;
      try {
        res = await uploadFile(h.app, session, "form.pdf", "x");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      expect(res.status).toBe(503);
      expect((await h.adapter.get({key})).toString()).toBe("%PDF-y");
      expect((await DocumentLink.findById(id))?.filesReceived).toBe(0);
    });

    it("still answers the audit failure when the cleanup read throws", async () => {
      const {id, session} = await requestOk();
      const link = await DocumentLink.findById(id);
      const key = `${link?.storageKey}form.pdf`;
      const head = spyOn(h.adapter, "head");
      const spies = failAuditWrites(async () => {
        head.mockRejectedValue(new Error("storage unavailable"));
      });
      let res: supertest.Response;
      try {
        res = await uploadFile(h.app, session, "form.pdf", "x");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
        head.mockRestore();
      }
      expect(res.status).toBe(503);
      // The cleanup could not confirm ownership, so the object is left in place.
      expect((await h.adapter.get({key})).toString()).toBe("%PDF-x");
      expect((await DocumentLink.findById(id))?.filesReceived).toBe(0);
    });

    const shareFile = async (name: string): Promise<{linkId: string; session: string}> => {
      await h.adapter.put({
        body: Buffer.from("hello"),
        contentType: "text/plain",
        key: `users/${ownerId}/${name}`,
      });
      const shared = await owner
        .post("/document-links/share")
        .send({key: name, recipientEmail: "family@example.com"})
        .expect(201);
      return {
        linkId: shared.body.data.link._id,
        session: await verifySession(h, shared.body.data.url.split("/").pop()),
      };
    };

    const download = (session: string): supertest.Test =>
      supertest(h.app)
        .post("/documents/links/download")
        .set("Authorization", `DocumentLink ${session}`);

    // Runs `change` on the link just before the download's atomic claim reads it.
    const changeBeforeClaim = (
      linkId: string,
      change: Record<string, unknown>
    ): {mockRestore: () => void} => {
      const original = DocumentLink.findOneAndUpdate.bind(DocumentLink);
      return spyOn(DocumentLink, "findOneAndUpdate").mockImplementationOnce(((
        ...args: Parameters<typeof DocumentLink.findOneAndUpdate>
      ) =>
        DocumentLink.updateOne({_id: linkId}, change).then(() =>
          original(...args)
        )) as unknown as typeof DocumentLink.findOneAndUpdate);
    };

    it("downloads a shared file with an encoded file name and counts the use", async () => {
      const {linkId, session} = await shareFile("note (1).txt");
      const res = await download(session).expect(200);
      expect(res.headers["content-disposition"]).toBe(
        "attachment; filename*=UTF-8''note%20%281%29.txt"
      );
      expect(res.headers["cache-control"]).toBe("no-store");
      expect((await DocumentLink.findById(linkId))?.downloadCount).toBe(1);
    });

    it("answers 401 Session required for an unknown session", async () => {
      const res = await download("not-a-real-session");
      expectAPIError(res, {status: 401, title: "Session required"});
    });

    it("answers 404 and gives the use back when the shared file is gone", async () => {
      const {linkId, session} = await shareFile("note.txt");
      await h.adapter.delete({key: `users/${ownerId}/note.txt`});
      const res = await download(session);
      expectAPIError(res, {status: 404, title: "File not found"});
      expect((await DocumentLink.findById(linkId))?.downloadCount).toBe(0);
    });

    it("answers 401 Session required when the session ends between the check and the download claim", async () => {
      const {linkId, session} = await shareFile("note.txt");
      const claim = changeBeforeClaim(linkId, {
        sessionExpiresAt: DateTime.now().minus({minutes: 1}).toJSDate(),
      });
      let res: supertest.Response;
      try {
        res = await download(session);
      } finally {
        claim.mockRestore();
      }
      expectAPIError(res, {status: 401, title: "Session required"});
      expect((await DocumentLink.findById(linkId))?.downloadCount).toBe(0);
    });

    it("answers 410 Link revoked when the owner revokes between the check and the download claim", async () => {
      const {linkId, session} = await shareFile("note.txt");
      const claim = changeBeforeClaim(linkId, {revokedAt: DateTime.now().toJSDate()});
      let res: supertest.Response;
      try {
        res = await download(session);
      } finally {
        claim.mockRestore();
      }
      expectAPIError(res, {status: 410, title: "Link revoked"});
      expect((await DocumentLink.findById(linkId))?.downloadCount).toBe(0);
    });
  });
});
