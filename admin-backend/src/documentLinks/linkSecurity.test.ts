import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {
  AuditApp,
  addAuthRoutes,
  apiErrorMiddleware,
  apiUnauthorizedMiddleware,
  createAuditEventModel,
  flushAuditRecorderForTests,
  generateTokens,
  LocalDiskStorageAdapter,
  logger,
  MemoryStorageAdapter,
  resetAuditRecorderForTests,
  type StorageAdapter,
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
import {DocumentLink} from "./documentLinkModel";
import {sha256} from "./linkSecrets";

type Mail = {to: string; subject: string; text: string; html?: string};
type Agent = Awaited<ReturnType<typeof authAsUser>>;

const APP_BASE_URL = "https://app.example.test";
const RECIPIENT = "r@example.com";
// Large enough that no table in this file trips the per-IP limiter, except where a test sets it.
const ROOMY_LIMIT = {max: 1000};

interface Harness {
  adapter: StorageAdapter;
  app: express.Application;
  mails: Mail[];
}

const buildApp = ({
  accessRateLimit = ROOMY_LIMIT,
  adapter = new MemoryStorageAdapter(),
}: {
  accessRateLimit?: {max?: number; windowMs?: number};
  adapter?: StorageAdapter;
} = {}): Harness => {
  const mails: Mail[] = [];
  const app = getBaseServer();
  setupAuth(app, UserModel as unknown as UserModelType);
  addAuthRoutes(app, UserModel as unknown as UserModelType);
  new AuditApp().register(app);
  new DocumentStorageApp({
    access: "authenticated",
    adapter,
    sharing: {
      accessRateLimit,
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

const idOf = async (email: string): Promise<string> => {
  const user = await UserModel.findOne({email});
  return String(user?._id);
};

const putFile = async (
  adapter: StorageAdapter,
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

const tokenFromUrl = (url: string): string => url.split("/").pop() ?? "";

const clearAuditModel = (): void => {
  resetAuditRecorderForTests();
  if (mongoose.connection.models.TerrenoAuditEvent) {
    mongoose.connection.deleteModel("TerrenoAuditEvent");
  }
};

const allAuditRows = async (): Promise<Array<Record<string, unknown>>> => {
  await flushAuditRecorderForTests();
  const AuditEvent = createAuditEventModel(mongoose.connection);
  const rows = await AuditEvent.find({modelName: "DocumentLink"}).lean();
  return rows as unknown as Array<Record<string, unknown>>;
};

// Makes every audit insert fail until the returned function is called.
const failAuditWrites = (): (() => void) => {
  const AuditEvent = createAuditEventModel(mongoose.connection);
  const failure = new Error("audit write failed");
  const spies = [
    spyOn(AuditEvent, "create").mockRejectedValue(failure),
    spyOn(AuditEvent, "insertMany").mockRejectedValue(failure),
    spyOn(AuditEvent.prototype, "save").mockRejectedValue(failure),
  ];
  return () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
  };
};

const access = (
  app: express.Application,
  name: "status" | "start" | "verify",
  body: Record<string, unknown>
): supertest.Test => supertest(app).post(`/document-links/access/${name}`).send(body);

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

const uploadPdf = (
  app: express.Application,
  session: string | undefined,
  filename: string
): supertest.Test => {
  const req = supertest(app)
    .post("/documents/links/upload")
    .attach("file", Buffer.from("%PDF-1.4 fake"), {contentType: "application/pdf", filename});
  return session ? req.set("Authorization", `DocumentLink ${session}`) : req;
};

const startCode = async (h: Harness, token: string, email = RECIPIENT): Promise<string> => {
  await access(h.app, "start", {email, token}).expect(202);
  return lastCode(h.mails);
};

const verifySession = async (h: Harness, token: string, email = RECIPIENT): Promise<string> => {
  const code = await startCode(h, token, email);
  const res = await access(h.app, "verify", {code, email, token}).expect(200);
  return res.body.data.session;
};

// A code digit run is only a leak when it is not part of a longer hex string (ids, digests).
const containsCode = (haystack: string, code: string): boolean =>
  new RegExp(`(?<![0-9a-f])${code}(?![0-9a-f])`, "i").test(haystack);

describe("document links: security", () => {
  let h: Harness;
  let ownerId: string;
  let adminId: string;
  let owner: Agent;
  let admin: Agent;

  const shareOk = async (
    extra: Record<string, unknown> = {},
    agent: Agent = owner
  ): Promise<{id: string; token: string; body: Record<string, unknown>}> => {
    const res = await agent
      .post("/document-links/share")
      .send({key: "note.txt", recipientEmail: RECIPIENT, ...extra});
    expect(res.status).toBe(201);
    return {body: res.body, id: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
  };

  const requestOk = async (): Promise<{id: string; token: string}> => {
    const res = await owner.post("/document-links/request").send({recipientEmail: RECIPIENT});
    expect(res.status).toBe(201);
    return {id: res.body.data.link._id, token: tokenFromUrl(res.body.data.url)};
  };

  const setup = async (options: Parameters<typeof buildApp>[0] = {}): Promise<void> => {
    h = buildApp(options);
    await putFile(h.adapter, `users/${ownerId}/note.txt`, "hello");
    owner = await authAsUser(h.app, "notAdmin");
    admin = await authAsUser(h.app, "admin");
  };

  beforeEach(async () => {
    await setupDb();
    clearAuditModel();
    await mongoose.connection.collection("auditevents").deleteMany({});
    await DocumentLink.deleteMany({});
    ownerId = await idOf("notAdmin@example.com");
    adminId = await idOf("admin@example.com");
    await setup();
  });

  afterEach(() => {
    clearAuditModel();
  });

  describe("owner-side access to another user's links", () => {
    const userBAgent = async (): Promise<Agent> => {
      const userB = await UserModel.create({email: "userb@example.com", name: "User B"});
      const {token} = await generateTokens(
        userB as unknown as Parameters<typeof generateTokens>[0]
      );
      return authWithToken(h.app, {token});
    };

    it("answers 404 to another non-admin and to an admin on read, revoke and activity, and leaves the link active", async () => {
      const {id} = await shareOk();
      const others = {admin, userB: await userBAgent()};
      for (const [who, agent] of Object.entries(others)) {
        for (const call of [
          (): supertest.Test => agent.get(`/document-links/${id}`),
          (): supertest.Test => agent.get(`/document-links/${id}/activity`),
          (): supertest.Test => agent.post(`/document-links/${id}/revoke`),
        ]) {
          const res = await call();
          expect({status: res.status, who}).toEqual({status: 404, who});
        }
        const list = await agent.get("/document-links");
        expect(list.status).toBe(200);
        expect(list.body.data).toHaveLength(0);
      }
      const read = await owner.get(`/document-links/${id}`).expect(200);
      expect(read.body.data.status).toBe("active");
      expect(read.body.data.revokedAt).toBeNull();
    });

    it("never lists another owner's links when the query names that owner", async () => {
      const {id} = await shareOk();
      const userB = await userBAgent();
      for (const query of [`ownerId=${ownerId}`, `ownerId[$ne]=${adminId}`, `_id=${id}`]) {
        const res = await userB.get(`/document-links?${query}`);
        if (res.status === 200) {
          expect(res.body.data).toHaveLength(0);
        } else {
          expect(res.status).toBeGreaterThanOrEqual(400);
          expect(res.status).toBeLessThan(500);
        }
      }
    });
  });

  describe("share keys outside the caller's own folder", () => {
    let rootDir: string;

    beforeEach(async () => {
      rootDir = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "link-keys-"));
      // Local disk validates keys the way the cloud adapters do, unlike the memory adapter.
      await setup({
        adapter: new LocalDiskStorageAdapter({
          publicBaseUrl: "https://api.example.test",
          rootDir,
          signingSecret: "s",
        }),
      });
      await putFile(h.adapter, `users/${adminId}/secret.txt`, "admin secret");
      await putFile(h.adapter, `users/${adminId}x/secret.txt`, "lookalike secret");
      await putFile(h.adapter, `users/${ownerId}x/secret.txt`, "lookalike secret");
      await putFile(h.adapter, "secret.txt", "root secret");
    });

    afterEach(async () => {
      await rm(rootDir, {force: true, recursive: true});
    });

    it("answers 404 File not found and saves no link for every escape attempt by a non-admin", async () => {
      const keys = [
        `../${adminId}/secret.txt`,
        `../../secret.txt`,
        `%2e%2e/${adminId}/secret.txt`,
        `..%2f${adminId}%2fsecret.txt`,
        `..\\${adminId}\\secret.txt`,
        `/users/${adminId}/secret.txt`,
        "/secret.txt",
        "note.txt\u0000.pdf",
        "\u0000",
        "sub//note.txt",
        "note.txt\r\nSet-Cookie: x=1",
        "./note.txt",
        `users/${ownerId}/note.txt`,
        `users/${ownerId}x/secret.txt`,
        `users/${adminId}/secret.txt`,
      ];
      for (const key of keys) {
        const res = await owner
          .post("/document-links/share")
          .send({key, recipientEmail: RECIPIENT});
        expect({key, status: res.status, title: res.body.title}).toEqual({
          key,
          status: 404,
          title: "File not found",
        });
      }
      expect(await DocumentLink.countDocuments({})).toBe(0);
    });

    it("lists the shareable prefix: the admin's own folder, and everything for a user", async () => {
      const adminList = await admin.get("/documents/").expect(200);
      expect(adminList.body.shareablePrefix).toBe(`users/${adminId}/`);
      const ownerList = await owner.get("/documents/").expect(200);
      expect(ownerList.body.shareablePrefix).toBe("");
    });

    it("answers 404 to an admin for a lookalike or escaping path next to their own folder", async () => {
      for (const key of [
        `users/${adminId}x/secret.txt`,
        `users/${adminId}/../${ownerId}/note.txt`,
        `users/${adminId}/..\\${ownerId}\\note.txt`,
        `users/${ownerId}/note.txt`,
        "note.txt\r\nX-Evil: 1",
      ]) {
        const res = await admin
          .post("/document-links/share")
          .send({key, recipientEmail: RECIPIENT});
        expect({key, status: res.status}).toEqual({key, status: 404});
      }
      expect(await DocumentLink.countDocuments({})).toBe(0);
      // The admin's own file by its alias path still works.
      await shareOk({key: `users/${adminId}/secret.txt`}, admin);
    });
  });

  describe("request link uploader", () => {
    it("cannot list, read, upload to or delete Documents with its session", async () => {
      const {token} = await requestOk();
      const session = await verifySession(h, token);
      for (const scheme of ["DocumentLink", "Bearer"]) {
        const header = `${scheme} ${session}`;
        const calls = [
          supertest(h.app).get("/documents/").set("Authorization", header),
          supertest(h.app).get(`/documents/download/requests/x.pdf`).set("Authorization", header),
          supertest(h.app).delete("/documents/note.txt").set("Authorization", header),
          supertest(h.app).delete("/documents/folder/requests").set("Authorization", header),
          supertest(h.app)
            .post("/documents/")
            .set("Authorization", header)
            .attach("file", Buffer.from("hi"), {contentType: "text/plain", filename: "x.txt"}),
          supertest(h.app).get("/document-links").set("Authorization", header),
        ];
        for (const call of calls) {
          expect((await call).status).toBe(401);
        }
      }
      expect((await h.adapter.get({key: `users/${ownerId}/note.txt`})).toString()).toBe("hello");
    });

    it("keeps names with path characters inside the request folder", async () => {
      const {id, token} = await requestOk();
      const session = await verifySession(h, token);
      const link = await DocumentLink.findById(id);
      const folder = link?.storageKey ?? "";
      expect(folder.startsWith(`users/${ownerId}/requests/`)).toBe(true);
      for (const name of ["../../evil.pdf", "..\\..\\evil.pdf", "a/b/../c.pdf", ".hidden.pdf"]) {
        const res = await uploadPdf(h.app, session, name);
        expect(res.status).toBe(201);
        expect(res.body.data.name).not.toMatch(/[/\\]/);
        expect(res.body.data.name.startsWith(".")).toBe(false);
      }
      const {objects} = await h.adapter.list({prefix: ""});
      const outside = objects
        .map((object) => object.key)
        .filter((key) => key !== `users/${ownerId}/note.txt` && !key.startsWith(folder));
      expect(outside).toEqual([]);
      for (const object of objects) {
        expect(object.key.split("/")).not.toContain("..");
      }
    });
  });

  describe("codes and sessions stay bound to one link", () => {
    it("rejects link A's code on link B and counts it against B", async () => {
      await putFile(h.adapter, `users/${ownerId}/other.txt`, "bravo");
      const a = await shareOk();
      const b = await shareOk({key: "other.txt"});
      const codeA = await startCode(h, a.token);
      let codeB = await startCode(h, b.token);
      while (codeB === codeA) {
        codeB = await startCode(h, b.token);
      }
      const res = await access(h.app, "verify", {code: codeA, email: RECIPIENT, token: b.token});
      expectAPIError(res, {status: 400, title: "Invalid code"});
      const linkB = await DocumentLink.findById(b.id);
      expect(linkB?.failedCodeAttempts).toBe(1);
      expect(linkB?.sessionDigest ?? null).toBeNull();
      // A's own code still works on A, and its session only reaches A's bytes.
      const verified = await access(h.app, "verify", {
        code: codeA,
        email: RECIPIENT,
        token: a.token,
      });
      expect(verified.status).toBe(200);
      const dl = await downloadBytes(h.app, verified.body.data.session);
      expect(dl.status).toBe(200);
      expect(dl.body).toBe("hello");
    });

    it("refuses a used code on a second verify and issues no second session", async () => {
      const {id, token} = await shareOk();
      const code = await startCode(h, token);
      const first = await access(h.app, "verify", {code, email: RECIPIENT, token}).expect(200);
      const before = await DocumentLink.findById(id);
      const replay = await access(h.app, "verify", {code, email: RECIPIENT, token});
      expectAPIError(replay, {status: 400, title: "Invalid code"});
      const after = await DocumentLink.findById(id);
      expect(after?.sessionDigest).toBe(before?.sessionDigest);
      expect(after?.sessionDigest).toBe(sha256(first.body.data.session));
      const verified = (await allAuditRows()).filter(
        (row) => (row.after as {shareAction?: string}).shareAction === "verified"
      );
      expect(verified).toHaveLength(1);
    });

    it("answers a wrong email with the same status and body as a wrong code", async () => {
      const {token} = await shareOk();
      const code = await startCode(h, token);
      const wrongEmail = await access(h.app, "verify", {
        code,
        email: "other@example.com",
        token,
      });
      const wrongCode = await access(h.app, "verify", {
        code: wrongCodeFor(code),
        email: RECIPIENT,
        token,
      });
      expect(wrongEmail.status).toBe(wrongCode.status);
      expect(wrongEmail.body).toEqual(wrongCode.body);
    });

    it("gives at most 5 wrong-code answers when many guesses race, and then refuses the right code", async () => {
      const {id, token} = await shareOk();
      const code = await startCode(h, token);
      const results = await Promise.all(
        Array.from({length: 15}, () =>
          access(h.app, "verify", {code: wrongCodeFor(code), email: RECIPIENT, token})
        )
      );
      const invalid = results.filter((res) => res.status === 400);
      const locked = results.filter((res) => res.status === 410);
      expect(invalid.length).toBeLessThanOrEqual(5);
      expect(invalid.length + locked.length).toBe(15);
      for (const res of locked) {
        expectAPIError(res, {status: 410, title: "Link locked"});
      }
      const link = await DocumentLink.findById(id);
      expect(link?.lockedAt).toBeTruthy();
      expectAPIError(await access(h.app, "verify", {code, email: RECIPIENT, token}), {
        status: 410,
        title: "Link locked",
      });
    });
  });

  describe("expiry boundary", () => {
    it("works 1 ms before expiresAt and refuses every route at exactly expiresAt", async () => {
      const createdAt = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      let restore = freezeTime(createdAt);
      const {token} = await shareOk({expiresInHours: 1});
      restore();
      const expiresAt = createdAt.plus({hours: 1});

      restore = freezeTime(expiresAt.minus({milliseconds: 1}));
      const before = await access(h.app, "status", {token}).expect(200);
      expect(before.body.data.status).toBe("active");
      const session = await verifySession(h, token);
      restore();

      freezeTime(expiresAt);
      const status = await access(h.app, "status", {token}).expect(200);
      expect(status.body.data.status).toBe("expired");
      expectAPIError(await access(h.app, "start", {email: RECIPIENT, token}), {
        status: 410,
        title: "Link expired",
      });
      expectAPIError(await access(h.app, "verify", {code: "123456", email: RECIPIENT, token}), {
        status: 410,
        title: "Link expired",
      });
      const dl = await downloadBytes(h.app, session);
      expectAPIError(dl, {status: 410, title: "Link expired"});
      expect(String(dl.body)).not.toContain("hello");
    });
  });

  describe("every public route", () => {
    it("sends Cache-Control: no-store on successes and errors", async () => {
      const share = await shareOk();
      const request = await requestOk();
      const shareCode = await startCode(h, share.token);
      const shareSession = (
        await access(h.app, "verify", {code: shareCode, email: RECIPIENT, token: share.token})
      ).body.data.session;
      const uploadSession = await verifySession(h, request.token);
      const responses: Array<[string, supertest.Response]> = [
        ["status ok", await access(h.app, "status", {token: share.token})],
        ["status 404", await access(h.app, "status", {token: "nope"})],
        ["status 400", await access(h.app, "status", {})],
        ["start ok", await access(h.app, "start", {email: RECIPIENT, token: share.token})],
        ["verify 400", await access(h.app, "verify", {code: "x", email: RECIPIENT, token: "nope"})],
        [
          "verify ok",
          await access(h.app, "verify", {
            code: lastCode(h.mails),
            email: RECIPIENT,
            token: share.token,
          }),
        ],
        ["download 401", await downloadBytes(h.app, undefined)],
        ["download ok", await downloadBytes(h.app, shareSession)],
        ["upload 401", await uploadPdf(h.app, undefined, "a.pdf")],
        ["upload ok", await uploadPdf(h.app, uploadSession, "a.pdf")],
      ];
      for (const [name, res] of responses) {
        expect({cacheControl: res.headers["cache-control"], name}).toEqual({
          cacheControl: "no-store",
          name,
        });
      }
    });

    it("answers 400 Validation failed, not 500, for object, array, number and null fields", async () => {
      const {id, token} = await shareOk();
      const routes: Array<{name: "status" | "start" | "verify"; body: Record<string, unknown>}> = [
        {body: {token}, name: "status"},
        {body: {email: RECIPIENT, token}, name: "start"},
        {body: {code: "123456", email: RECIPIENT, token}, name: "verify"},
      ];
      const hostile: unknown[] = [{$ne: null}, {$gt: ""}, ["a"], [token], 123, null, true];
      for (const {body, name} of routes) {
        for (const field of Object.keys(body)) {
          for (const value of hostile) {
            const res = await access(h.app, name, {...body, [field]: value});
            expect({field, name, status: res.status, title: res.body.title, value}).toEqual({
              field,
              name,
              status: 400,
              title: "Validation failed",
              value,
            });
          }
        }
      }
      expect(h.mails).toHaveLength(0);
      const link = await DocumentLink.findById(id);
      expect(link?.failedCodeAttempts).toBe(0);
      expect(link?.codesSentAt).toHaveLength(0);
    });

    it("answers an unknown or malformed token with one identical 404 on status, start and verify", async () => {
      const tokens = ["nope", "A".repeat(43), "../../etc/passwd", "%00", " "];
      const bodies: string[] = [];
      for (const token of tokens) {
        for (const [name, extra] of [
          ["status", {}],
          ["start", {email: RECIPIENT}],
          ["verify", {code: "123456", email: RECIPIENT}],
        ] as const) {
          const res = await access(h.app, name, {...extra, token});
          expectAPIError(res, {status: 404, title: "Link not found"});
          bodies.push(JSON.stringify(res.body));
        }
      }
      expect(new Set(bodies).size).toBe(1);
    });

    it("keeps status, start and verify working when the best-effort audit insert fails", async () => {
      const {token} = await shareOk();
      await flushAuditRecorderForTests();
      const restore = failAuditWrites();
      try {
        expect((await access(h.app, "status", {token})).status).toBe(200);
        expect((await access(h.app, "start", {email: RECIPIENT, token})).status).toBe(202);
        const code = lastCode(h.mails);
        expect(
          (await access(h.app, "verify", {code: wrongCodeFor(code), email: RECIPIENT, token}))
            .status
        ).toBe(400);
        expect((await access(h.app, "verify", {code, email: RECIPIENT, token})).status).toBe(200);
        await flushAuditRecorderForTests();
      } finally {
        restore();
      }
    });

    it("answers 503 and saves no link and sends no mail when the audit insert fails on a request link", async () => {
      await flushAuditRecorderForTests();
      const restore = failAuditWrites();
      let res: supertest.Response;
      try {
        res = await owner
          .post("/document-links/request")
          .send({recipientEmail: RECIPIENT, sendEmail: true});
      } finally {
        restore();
      }
      expectAPIError(res, {status: 503, title: "Audit log unavailable"});
      expect(await DocumentLink.countDocuments({})).toBe(0);
      expect(h.mails).toHaveLength(0);
    });
  });

  describe("secrets", () => {
    it("never shows the token, code or session in owner views, audit rows, stored links or logs", async () => {
      const logged: unknown[] = [];
      const spies = (["debug", "error", "info", "warn"] as const).map((level) =>
        spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
          logged.push(args);
          return logger;
        }) as never)
      );
      let token = "";
      let session = "";
      const codes: string[] = [];
      let id = "";
      try {
        const created = await owner
          .post("/document-links/share")
          .send({key: "note.txt", recipientEmail: RECIPIENT, sendEmail: true})
          .expect(201);
        id = created.body.data.link._id;
        token = tokenFromUrl(created.body.data.url);
        // The create response carries the token once, in the url, and nothing else secret.
        expect(JSON.stringify(created.body).split(token)).toHaveLength(2);
        expect(JSON.stringify(created.body)).not.toMatch(/Digest|codeSecret/);
        expect(h.mails[0].text).toContain(token);

        await access(h.app, "status", {token}).expect(200);
        codes.push(await startCode(h, token));
        await access(h.app, "verify", {code: wrongCodeFor(codes[0]), email: RECIPIENT, token});
        codes.push(await startCode(h, token));
        const verified = await access(h.app, "verify", {code: codes[1], email: RECIPIENT, token});
        session = verified.body.data.session;
        expect(typeof session).toBe("string");
        await downloadBytes(h.app, session).expect(200);
        await flushAuditRecorderForTests();
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }

      const views = [
        (await owner.get("/document-links").expect(200)).body,
        (await owner.get(`/document-links/${id}`).expect(200)).body,
        (await owner.get(`/document-links/${id}/activity`).expect(200)).body,
      ];
      const audit = await allAuditRows();
      expect(audit.length).toBeGreaterThan(0);
      const stored = await DocumentLink.collection.find({}).toArray();
      const places: Record<string, string> = {
        audit: JSON.stringify(audit),
        logs: JSON.stringify(logged),
        stored: JSON.stringify(stored),
        views: JSON.stringify(views),
      };
      for (const [place, text] of Object.entries(places)) {
        expect({
          leaksSession: text.includes(session),
          leaksToken: text.includes(token),
          place,
        }).toEqual({leaksSession: false, leaksToken: false, place});
        for (const code of codes) {
          expect({leaksCode: containsCode(text, code), place}).toEqual({leaksCode: false, place});
        }
      }
      expect(stored).toHaveLength(1);
      expect(stored[0].tokenDigest).toBe(sha256(token));
      expect(stored[0].sessionDigest).toBe(sha256(session));
      for (const view of views) {
        expect(JSON.stringify(view)).not.toMatch(/tokenDigest|sessionDigest|codeDigest|storageKey/);
      }
    });
  });

  describe("download and upload hardening", () => {
    it("encodes CR and LF in the download file name so no header can be injected", async () => {
      // Storage refuses such keys, so the stored display name is set directly.
      const {id, token} = await shareOk();
      await DocumentLink.updateOne(
        {_id: id},
        {$set: {fileName: 'a"\r\nSet-Cookie: stolen=1\r\nX-Evil: 1.txt'}}
      );
      const session = await verifySession(h, token);
      const dl = await downloadBytes(h.app, session);
      expect(dl.status).toBe(200);
      expect(dl.headers["set-cookie"]).toBeUndefined();
      expect(dl.headers["x-evil"]).toBeUndefined();
      const disposition = dl.headers["content-disposition"] as string;
      expect(disposition.startsWith("attachment; filename*=UTF-8''")).toBe(true);
      expect(disposition).toContain("%0D%0A");
      expect(disposition).not.toMatch(/[\r\n"]/);
      expect(dl.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("does not let a spoofed X-Forwarded-For reset the per-IP access budget", async () => {
      await setup({accessRateLimit: {max: 3}});
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await supertest(h.app)
          .post("/document-links/access/status")
          .set("X-Forwarded-For", `203.0.113.${i + 1}`)
          .send({token: "nope"});
        statuses.push(res.status);
      }
      expect(statuses).toEqual([404, 404, 404, 429, 429]);
    });

    it("keys the budget on the proxy-appended address when trust proxy is 1", async () => {
      await setup({accessRateLimit: {max: 3}});
      h.app.set("trust proxy", 1);
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await supertest(h.app)
          .post("/document-links/access/status")
          .set("X-Forwarded-For", `203.0.113.${i + 1}, 192.0.2.10`)
          .send({token: "nope"});
        statuses.push(res.status);
      }
      expect(statuses).toEqual([404, 404, 404, 429, 429]);
    });

    it("does not let a spoofed X-Forwarded-For reset the per-IP download budget", async () => {
      await setup({accessRateLimit: {max: 3}});
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await downloadBytes(h.app, "made-up").set(
          "X-Forwarded-For",
          `198.51.100.${i + 1}`
        );
        statuses.push(res.status);
      }
      expect(statuses).toEqual([401, 401, 401, 429, 429]);
    });
  });

  describe("outgoing mail", () => {
    it("rejects a recipient email that carries CR, LF or extra addresses", async () => {
      for (const recipientEmail of [
        "r@example.com\r\nBcc: x@example.com",
        "r@example.com\nBcc: x@example.com",
        "r@example.com, x@example.com",
        "<script>@example.com",
      ]) {
        const res = await owner
          .post("/document-links/share")
          .send({key: "note.txt", recipientEmail, sendEmail: true});
        expect({recipientEmail, status: res.status}).toEqual({recipientEmail, status: 400});
      }
      expect(h.mails).toHaveLength(0);
      expect(await DocumentLink.countDocuments({})).toBe(0);
    });

    it("keeps CR and LF in the sender's name out of the subject and body of every mail", async () => {
      await UserModel.updateOne(
        {email: "notAdmin@example.com"},
        {$set: {name: "Mallory\r\nBcc: x@example.com\r\n\r\n<b>hi</b>"}}
      );
      const {token} = await shareOk({
        note: "<script>x</script>\r\nBcc: y@example.com",
        sendEmail: true,
      });
      await startCode(h, token);
      await owner
        .post("/document-links/request")
        .send({recipientEmail: RECIPIENT, sendEmail: true})
        .expect(201);
      expect(h.mails).toHaveLength(3);
      for (const mail of h.mails) {
        expect(mail.subject).not.toMatch(/[\r\n]/);
        expect(mail.to).toBe(RECIPIENT);
        expect(mail.html).toBeUndefined();
        expect(mail.text).not.toMatch(/Mallory[\r\n]/);
        expect(mail.text).not.toContain("y@example.com");
        expect(mail.text).not.toContain("<script>");
      }
    });
  });
});
