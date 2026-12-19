/**
 * The example signing host: what survives a process restart, which browser origins may use the
 * guest cookie, and where the adapters and test routes refuse to exist.
 */
import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import path from "node:path";
import {
  generateTokens,
  type SigningEvidenceExport,
  TerrenoApp,
  verifySigningExport,
} from "@terreno/api";
import type express from "express";
import {PDFDocument} from "pdf-lib";
import supertest from "supertest";

import {User as UserModel} from "../models/user";
import type {UserDocument} from "../types/models/userTypes";
import {createExampleSigning, type ExampleSigning} from "./exampleSigningApp";

const ENV_KEYS = [
  "NODE_ENV",
  "SIGNING_ALLOWED_ORIGINS",
  "SIGNING_DATA_DIR",
  "SIGNING_KMS_SECRET",
  "SIGNING_PRIVATE_KEY_PEM",
  "SIGNING_TEST_ROUTES",
] as const;

interface Host {
  app: express.Application;
  signing: ExampleSigning;
}

/** A fresh host over the configured data directory, as a newly started process would build. */
const startHost = (): Host => {
  const signing = createExampleSigning();
  const terreno = new TerrenoApp({
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as never,
  });
  for (const plugin of signing.plugins) {
    terreno.register(plugin);
  }
  terreno.register(signing.app);
  return {app: terreno.build(), signing};
};

const ownerToken = async (): Promise<string> => {
  const email = `signing-owner-${crypto.randomUUID()}@example.com`;
  const user = (await UserModel.register(
    {admin: false, email, name: email} as never,
    "password12345"
  )) as unknown as UserDocument;
  const {token} = await generateTokens(user);
  return String(token);
};

const onePagePdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 160]);
  return Buffer.from(await doc.save());
};

interface Mail {
  code?: string;
  invitation?: string;
  to: string;
}

const mailbox = async (app: express.Application): Promise<Mail[]> =>
  (await supertest(app).get("/signing/test/mailbox").expect(200)).body.data as Mail[];

const GUEST = "guest@example.com";

/** Sends a one-signer envelope and returns its id. */
const sendEnvelope = async (app: express.Application, token: string): Promise<string> => {
  const auth = {authorization: `Bearer ${token}`};
  const started = await supertest(app).post("/signing/start").set(auth).send({}).expect(200);
  const id: string = started.body.data.id;
  await supertest(app)
    .put(`/signing/${id}/upload`)
    .set(auth)
    .set("content-type", "application/pdf")
    .send(await onePagePdf())
    .expect(200);
  const prepared = await supertest(app)
    .post(`/signing/${id}/prepare`)
    .set(auth)
    .send({revision: 0})
    .expect(200);
  const saved = await supertest(app)
    .post(`/signing/${id}/saveDraft`)
    .set(auth)
    .send({
      participants: [{email: GUEST, id: "p1", name: "Gia Guest"}],
      revision: prepared.body.data.revision,
      spots: [
        {h: 0.2, id: "s1", page: 0, participantId: "p1", type: "signature", w: 0.5, x: 0.1, y: 0.1},
      ],
    })
    .expect(200);
  await supertest(app)
    .post(`/signing/${id}/send`)
    .set(auth)
    .send({revision: saved.body.data.revision})
    .expect(200);
  return id;
};

type Agent = ReturnType<typeof supertest.agent>;

const verifyGuest = async (app: express.Application, invitation: string): Promise<Agent> => {
  const guest = supertest.agent(app);
  await guest.post("/signing/challenge").send({invitation}).expect(200);
  const code = [...(await mailbox(app))].reverse().find((mail) => mail.code)?.code;
  await guest.post("/signing/verify").send({code, invitation}).expect(200);
  return guest;
};

describe("example signing host", () => {
  const saved: Record<string, string | undefined> = {};
  let dataDirectory = "";

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
    }
    dataDirectory = await mkdtemp(path.join(tmpdir(), "signing-example-"));
    process.env.SIGNING_DATA_DIR = dataDirectory;
    process.env.SIGNING_TEST_ROUTES = "true";
    delete process.env.SIGNING_ALLOWED_ORIGINS;
    delete process.env.SIGNING_PRIVATE_KEY_PEM;
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    await rm(dataDirectory, {force: true, recursive: true});
  });

  it("delivers pending mail and expires overdue requests when the server starts", async () => {
    const {app, plugins} = createExampleSigning();
    const deliver = spyOn(app, "deliverPending");
    const expire = spyOn(app, "expireOverdue");
    const server = createServer();
    try {
      for (const plugin of plugins) {
        plugin.onServerCreated?.(server);
      }
      expect(deliver).toHaveBeenCalledTimes(1);
      await deliver.mock.results[0].value;
      expect(expire).toHaveBeenCalledTimes(1);
      await expire.mock.results[0].value;
    } finally {
      server.close();
      deliver.mockRestore();
      expire.mockRestore();
    }
  });

  it("keeps the PDF, queued mail and verifiable evidence across a restart, with the same key", async () => {
    const token = await ownerToken();
    const auth = {authorization: `Bearer ${token}`};
    const first = startHost();
    const pinned = {[first.signing.publicKey.keyId]: first.signing.publicKey.pem};
    // The provider is down when the sender sends, so the invitation is only queued.
    await supertest(first.app).post("/signing/test/mail/hold").send({enabled: true}).expect(200);
    const id = await sendEnvelope(first.app, token);
    expect(await mailbox(first.app)).toEqual([]);

    // A new process: nothing in memory carries over, only the database and the data directory.
    const second = startHost();
    expect(second.signing.publicKey).toEqual(first.signing.publicKey);
    expect(await mailbox(second.app)).toEqual([]);
    expect(await second.signing.app.deliverPending()).toEqual({failed: 0, sent: 1});
    const invitations = (await mailbox(second.app)).filter((mail) => mail.invitation);
    expect(invitations.map((mail) => mail.to)).toEqual([GUEST]);

    // The page frozen before the restart is still served, and the recipient can finish.
    const page = await supertest(second.app)
      .post(`/signing/${id}/retrieve`)
      .set(auth)
      .send({page: 0})
      .expect(200);
    expect(page.headers["content-type"]).toContain("image/png");
    const guest = await verifyGuest(second.app, String(invitations[0].invitation));
    const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
    await guest
      .post("/signing/sign")
      .send({
        acceptedDisclosure: true,
        digest: review.digest,
        fields: [{id: "s1", mark: {kind: "typed", text: "Gia Guest"}}],
        intent: true,
        previewDigest: review.previewDigest,
        requestId: "restart-sign",
      })
      .expect(200);

    // A third process exports the evidence; it verifies against the key pinned at the start.
    const third = startHost();
    const exported = (
      await supertest(third.app)
        .post(`/signing/${id}/retrieve`)
        .set(auth)
        .send({kind: "evidence"})
        .expect(200)
    ).body as SigningEvidenceExport;
    expect(exported.manifest.keyId).toBe(first.signing.publicKey.keyId);
    expect(await verifySigningExport(exported, pinned)).toEqual({ok: true});
    expect(exported.reviewPages).toHaveLength(1);
  });

  it("accepts the guest cookie from the example web origin and refuses any other origin", async () => {
    const token = await ownerToken();
    const {app} = startHost();
    await sendEnvelope(app, token);
    const invitation = String((await mailbox(app)).find((mail) => mail.invitation)?.invitation);
    const guest = await verifyGuest(app, invitation);

    await guest.post("/signing/review").set("origin", "http://localhost:8082").send({}).expect(200);
    const refused = await guest
      .post("/signing/review")
      .set("origin", "https://evil.example")
      .send({})
      .expect(403);
    expect(refused.body.title).toBe("Cross-origin request refused");
    // A look-alike of the trusted origin is still a different origin.
    await guest
      .post("/signing/review")
      .set("origin", "http://localhost:8082.evil.example")
      .send({})
      .expect(403);
  });

  it("never treats a wildcard CORS entry as an allowed signing origin", async () => {
    process.env.SIGNING_ALLOWED_ORIGINS = "https://*.example.com, https://app.example.com";
    const token = await ownerToken();
    const {app} = startHost();
    await sendEnvelope(app, token);
    const invitation = String((await mailbox(app)).find((mail) => mail.invitation)?.invitation);
    const guest = await verifyGuest(app, invitation);
    await guest
      .post("/signing/review")
      .set("origin", "https://app.example.com")
      .send({})
      .expect(200);
    await guest.post("/signing/review").set("origin", "https://a.example.com").send({}).expect(403);
    await guest.post("/signing/review").set("origin", "http://localhost:8082").send({}).expect(403);
  });

  it("mounts the control routes only when a test run asks for them", async () => {
    delete process.env.SIGNING_TEST_ROUTES;
    const {app} = startHost();
    await supertest(app).get("/signing/test/mailbox").expect(404);
    await supertest(app).post("/signing/test/mail/hold").send({enabled: true}).expect(404);
    await supertest(app).post("/signing/test/drain").send({enabled: true}).expect(404);
    await supertest(app).post("/signing/test/worker/restart").send({}).expect(404);
  });

  it("keeps the default per-IP guest allowance unless a test run asks for the control routes", async () => {
    const challenge = async (app: express.Application): Promise<number> =>
      (await supertest(app).post("/signing/challenge").send({invitation: "unknown-link"})).status;
    const statuses = async (app: express.Application): Promise<number[]> => {
      const seen: number[] = [];
      for (let attempt = 0; attempt < 31; attempt += 1) {
        seen.push(await challenge(app));
      }
      return seen;
    };

    // One address running a whole suite of recipients is not cut off partway through.
    expect(await statuses(startHost().app)).not.toContain(429);

    delete process.env.SIGNING_TEST_ROUTES;
    const guarded = await statuses(startHost().app);
    expect(guarded.slice(0, 30)).not.toContain(429);
    expect(guarded[30]).toBe(429);
  });

  it("refuses to start in production, even with a secret and the test flag set", async () => {
    process.env.NODE_ENV = "production";
    process.env.SIGNING_KMS_SECRET = "a-real-looking-secret";
    expect(() => createExampleSigning()).toThrow(/development and tests only/);
  });
});
