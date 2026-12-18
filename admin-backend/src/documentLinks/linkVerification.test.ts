import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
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
import {expectAPIError, freezeTime} from "@terreno/test";
import type express from "express";
import {DateTime} from "luxon";
import mongoose from "mongoose";
import supertest from "supertest";

import {DocumentStorageApp} from "../documentStorageApp";
import {DocumentLink} from "./documentLinkModel";

type Mail = {to: string; subject: string; text: string; html?: string};

const APP_BASE_URL = "https://app.example.test";
const RECIPIENT = "r@example.com";

interface Harness {
  adapter: MemoryStorageAdapter;
  app: express.Application;
  mails: Mail[];
}

// Set per test to make the next mails fail with an error that quotes the recipient.
let mailError: Error | null = null;

const buildApp = (accessRateLimit?: {max?: number; windowMs?: number}): Harness => {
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
      accessRateLimit,
      appBaseUrl: APP_BASE_URL,
      codeSecret: "test-code-secret",
      sendMail: async (mail: Mail): Promise<void> => {
        if (mailError) {
          throw mailError;
        }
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

const wrongCodeFor = (code: string): string => (code === "000000" ? "000001" : "000000");

const tokenFromUrl = (url: string): string => url.slice(`${APP_BASE_URL}/share/`.length);

describe("document links: verification hardening", () => {
  let h: Harness;
  let ownerId: string;
  let owner: Awaited<ReturnType<typeof authAsUser>>;
  let token: string;
  let linkId: string;

  const start = (email: string = RECIPIENT, tok: string = token): supertest.Test => {
    return supertest(h.app).post("/document-links/access/start").send({email, token: tok});
  };

  const verify = (code: string, email: string = RECIPIENT, tok: string = token): supertest.Test => {
    return supertest(h.app).post("/document-links/access/verify").send({code, email, token: tok});
  };

  const status = (tok: string = token): supertest.Test => {
    return supertest(h.app).post("/document-links/access/status").send({token: tok});
  };

  const linkStatus = async (): Promise<string> => {
    const res = await owner.get(`/document-links/${linkId}`).expect(200);
    return res.body.data.status;
  };

  const auditRows = async (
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
    const created = await owner
      .post("/document-links/share")
      .send({key: "note.txt", recipientEmail: RECIPIENT})
      .expect(201);
    token = tokenFromUrl(created.body.data.url);
    linkId = created.body.data.link._id;
  });

  afterEach(() => {
    mailError = null;
    resetAuditRecorderForTests();
    if (mongoose.connection.models.TerrenoAuditEvent) {
      mongoose.connection.deleteModel("TerrenoAuditEvent");
    }
  });

  describe("email enumeration", () => {
    it("answers a wrong email with the identical 202 body, sends no mail and writes no codeSent row", async () => {
      const right = await start().expect(202);
      const mailsAfterRight = h.mails.length;
      const codeSentAfterRight = (await auditRows("codeSent")).length;
      expect(mailsAfterRight).toBe(1);
      expect(codeSentAfterRight).toBe(1);

      const wrong = await start("other@example.com");
      expect(wrong.status).toBe(202);
      expect(wrong.body).toEqual(right.body);
      expect(wrong.body.data).toEqual({sent: true});
      expect(h.mails).toHaveLength(mailsAfterRight);
      expect(await auditRows("codeSent")).toHaveLength(codeSentAfterRight);
    });

    it("does not use up the 5-codes-per-hour cap with wrong-email starts", async () => {
      for (let i = 0; i < 10; i++) {
        const res = await start(`other${i}@example.com`);
        expect(res.status).toBe(202);
      }
      expect(h.mails).toHaveLength(0);
      await start().expect(202);
      expect(h.mails).toHaveLength(1);
      expect(h.mails[0].to).toBe(RECIPIENT);
    });
  });

  describe("code lifetime and replacement", () => {
    it("lets only the second code verify when start is called twice", async () => {
      await start().expect(202);
      const first = lastCode(h.mails);
      await start().expect(202);
      const second = lastCode(h.mails);
      expect(h.mails).toHaveLength(2);
      const stale = first === second ? wrongCodeFor(second) : first;
      expectAPIError(await verify(stale), {status: 400, title: "Invalid code"});
      const ok = await verify(second);
      expect(ok.status).toBe(200);
      expect(typeof ok.body.data.session).toBe("string");
    });

    it("rejects a code older than 10 minutes with 400 Invalid code", async () => {
      const base = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      freezeTime(base);
      await start().expect(202);
      const code = lastCode(h.mails);
      freezeTime(base.plus({minutes: 11}));
      expectAPIError(await verify(code), {status: 400, title: "Invalid code"});
    });

    it("accepts the code just inside 10 minutes", async () => {
      const base = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      freezeTime(base);
      await start().expect(202);
      const code = lastCode(h.mails);
      freezeTime(base.plus({minutes: 9, seconds: 59}));
      expect((await verify(code)).status).toBe(200);
    });
  });

  describe("lockout", () => {
    it("verifies with the right code after 4 wrong codes", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      for (let i = 0; i < 4; i++) {
        expectAPIError(await verify(wrongCodeFor(code)), {status: 400, title: "Invalid code"});
      }
      expect((await verify(code)).status).toBe(200);
      expect(await linkStatus()).toBe("active");
    });

    it("refuses the right code once the failure count has reached the cap", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      await DocumentLink.collection.updateMany({}, {$set: {failedCodeAttempts: 5}});
      expect((await verify(code)).status).not.toBe(200);
    });

    it("locks exactly once when parallel wrong codes cross the cap", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      await DocumentLink.collection.updateMany({}, {$set: {failedCodeAttempts: 3}});
      await Promise.all([0, 1, 2].map(() => verify(wrongCodeFor(code))));
      expect(await linkStatus()).toBe("locked");
      expect(await auditRows("locked")).toHaveLength(1);
      expectAPIError(await verify(code), {status: 410, title: "Link locked"});
    });

    it("locks the link after 5 wrong codes: every access route answers 410 Link locked", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      for (let i = 0; i < 5; i++) {
        expectAPIError(await verify(wrongCodeFor(code)), {status: 400, title: "Invalid code"});
      }
      expectAPIError(await verify(code), {status: 410, title: "Link locked"});
      expectAPIError(await start(), {status: 410, title: "Link locked"});
      expectAPIError(await status(), {status: 410, title: "Link locked"});
      expect(await linkStatus()).toBe("locked");
      expect(await auditRows("locked")).toHaveLength(1);
    });

    it("keeps a locked link locked and writes only one locked row on repeat calls", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      for (let i = 0; i < 5; i++) {
        await verify(wrongCodeFor(code));
      }
      await verify(code);
      await verify(code);
      expect(await auditRows("locked")).toHaveLength(1);
      expect(h.mails).toHaveLength(1);
    });

    it("does not count a right code with a different email toward lockout", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      for (let i = 0; i < 10; i++) {
        expectAPIError(await verify(code, "other@example.com"), {
          status: 400,
          title: "Invalid code",
        });
      }
      expect(await linkStatus()).toBe("active");
      expect((await verify(code)).status).toBe(200);
    });

    it("counts only wrong codes entered with the recipient email: 4 failures plus 3 wrong-email verifies stays active", async () => {
      await start().expect(202);
      const code = lastCode(h.mails);
      for (let i = 0; i < 4; i++) {
        await verify(wrongCodeFor(code)).expect(400);
      }
      for (let i = 0; i < 3; i++) {
        await verify(wrongCodeFor(code), "other@example.com").expect(400);
      }
      expect(await linkStatus()).toBe("active");
      expect((await verify(code)).status).toBe(200);
    });
  });

  describe("resend cap", () => {
    it("sends no mail on the 6th start within an hour, still answers 202, and writes a codeLimit refused row", async () => {
      for (let i = 0; i < 5; i++) {
        const res = await start();
        expect(res.status).toBe(202);
      }
      expect(h.mails).toHaveLength(5);
      const sixth = await start();
      expect(sixth.status).toBe(202);
      expect(sixth.body.data).toEqual({sent: true});
      expect(h.mails).toHaveLength(5);
      const refused = await auditRows("refused");
      expect(refused).toHaveLength(1);
      expect((refused[0].after?.detail as {status?: string} | undefined)?.status).toBe("codeLimit");
    });
  });

  describe("concurrency and logging", () => {
    it("lets parallel starts take no more than the hourly cap of codes", async () => {
      await Promise.all(Array.from({length: 9}, () => start()));
      expect(h.mails).toHaveLength(5);
      const stored = await DocumentLink.findById(linkId);
      expect(stored?.codesSentAt).toHaveLength(5);
    });

    it("keeps a newer code when an older send fails after it", async () => {
      await start().expect(202);
      const first = await DocumentLink.findById(linkId);
      const firstDigest = first?.codeDigest;
      // A newer start lands between the older claim and its failed send.
      await DocumentLink.updateOne({_id: linkId}, {$set: {codeDigest: "newer-digest"}});
      mailError = new Error("provider down");
      await start().expect(202);
      const after = await DocumentLink.findById(linkId);
      expect(firstDigest).toBeTruthy();
      expect(after?.codeDigest).not.toBe(firstDigest);
    });

    it("logs neither the recipient nor the provider message when a code mail fails", async () => {
      mailError = new Error(`SMTP rejected ${RECIPIENT} for https://app/share/SECRETTOKEN`);
      const warn = spyOn(logger, "warn");
      await start().expect(202);
      const logged = JSON.stringify(warn.mock.calls);
      warn.mockRestore();
      expect(logged).toContain("Document link code email failed");
      expect(logged).not.toContain(RECIPIENT);
      expect(logged).not.toContain("SECRETTOKEN");
    });

    it("logs neither the recipient nor the provider message when the share mail fails", async () => {
      mailError = new Error(`SMTP rejected ${RECIPIENT} for https://app/share/SECRETTOKEN`);
      const warn = spyOn(logger, "warn");
      await owner
        .post("/document-links/share")
        .send({key: "note.txt", recipientEmail: RECIPIENT, sendEmail: true})
        .expect(201);
      const logged = JSON.stringify(warn.mock.calls);
      warn.mockRestore();
      expect(logged).toContain("Document link email failed");
      expect(logged).not.toContain("SECRETTOKEN");
    });
  });

  describe("rejected codes", () => {
    it("writes a codeRejected row without the submitted code or address", async () => {
      await start().expect(202);
      const wrong = wrongCodeFor(lastCode(h.mails));
      await verify(wrong, "stranger@example.com").expect(400);
      await verify(wrong).expect(400);
      const rows = await auditRows("codeRejected");
      expect(rows).toHaveLength(2);
      const logged = JSON.stringify(rows.map((row) => row.after));
      expect(logged).not.toContain(wrong);
      expect(logged).not.toContain("stranger@example.com");
    });
  });

  describe("IP rate limit", () => {
    it("answers the 31st access call from one IP within 15 minutes with 429", async () => {
      freezeTime(DateTime.fromISO("2026-12-17T12:00:00.000Z"));
      for (let i = 0; i < 30; i++) {
        const res = await status();
        expect(res.status).toBe(200);
      }
      const limited = await status();
      expect(limited.status).toBe(429);
    });

    it("honors sharing.accessRateLimit", async () => {
      h = buildApp({max: 2, windowMs: 60_000});
      freezeTime(DateTime.fromISO("2026-12-17T12:00:00.000Z"));
      await status().expect(200);
      await status().expect(200);
      expect((await status()).status).toBe(429);
    });

    it("counts start and verify calls in the same budget as status", async () => {
      freezeTime(DateTime.fromISO("2026-12-17T12:00:00.000Z"));
      for (let i = 0; i < 10; i++) {
        await status();
        await start("other@example.com");
        await verify("000000", "other@example.com");
      }
      expect((await status()).status).toBe(429);
      expect((await start()).status).toBe(429);
      expect((await verify("000000")).status).toBe(429);
    });

    it("lets the same IP through again after the 15-minute window", async () => {
      const base = DateTime.fromISO("2026-12-17T12:00:00.000Z");
      freezeTime(base);
      for (let i = 0; i < 31; i++) {
        await status();
      }
      expect((await status()).status).toBe(429);
      freezeTime(base.plus({minutes: 16}));
      expect((await status()).status).toBe(200);
    });
  });
});
