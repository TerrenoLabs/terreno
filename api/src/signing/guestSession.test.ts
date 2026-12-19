import {beforeEach, describe, expect, it} from "bun:test";
import {createHash} from "node:crypto";
import type express from "express";
import {PDFDocument, rgb} from "pdf-lib";
import {PNG} from "pngjs";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {prepare} from "./renderer/prepare";
import {SigningApp} from "./signingApp";
import {createFixtureSigningPorts, type FixtureSigningPorts} from "./tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;

type Agent = ReturnType<typeof supertest.agent>;

interface Sent {
  app: express.Application;
  envelopeId: string;
  fixture: FixtureSigningPorts;
  invitations: Record<string, string>;
  sender: Awaited<ReturnType<typeof authAsUser>>;
}

const RECIPIENTS = [
  {email: "ada@example.com", id: "p1", name: "Ada"},
  {email: "bo@example.com", id: "p2", name: "Bo"},
];

const buildApp = (fixture: FixtureSigningPorts): express.Application => {
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  const storage = fixture.ports.storage;
  const ports = {
    ...fixture.ports,
    renderer: {
      prepare: async ({envelopeId}: {envelopeId: string}) => {
        const prepared = await prepare({envelopeId, storage});
        return {pages: prepared.pages.map(({height, width}) => ({height, width}))};
      },
    },
  };
  terreno.register(new SigningApp({ports}));
  return terreno.build();
};

const unwrap = <T>(body: {data?: T} & T): T => (body.data ?? body) as T;

/** Sends a one-page envelope with one signature spot per recipient. */
const sendEnvelope = async (
  fixture: FixtureSigningPorts,
  app: express.Application
): Promise<Omit<Sent, "app" | "fixture">> => {
  const sender = await authAsUser(app, "admin");
  const started = await sender.post("/signing/start").send({}).expect(200);
  const envelopeId = unwrap<{id: string}>(started.body).id;
  const doc = await PDFDocument.create();
  // Visible content, so a served page can be told apart from a blank one.
  doc
    .addPage([612, 792])
    .drawRectangle({color: rgb(0, 0, 1), height: 200, width: 300, x: 100, y: 400});
  await fixture.stageUpload(envelopeId, Buffer.from(await doc.save()));
  const prepared = await sender
    .post(`/signing/${envelopeId}/prepare`)
    .send({revision: 0})
    .expect(200);
  await sender
    .post(`/signing/${envelopeId}/saveDraft`)
    .send({
      participants: RECIPIENTS,
      revision: unwrap<{revision: number}>(prepared.body).revision,
      spots: RECIPIENTS.map((recipient, index) => ({
        h: 0.1,
        id: `s-${recipient.id}`,
        label: "Signature",
        page: 0,
        participantId: recipient.id,
        type: "signature",
        w: 0.3,
        x: 0.1,
        y: 0.1 + index * 0.3,
      })),
    })
    .expect(200);
  const saved = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
  await sender
    .post(`/signing/${envelopeId}/send`)
    .send({revision: unwrap<{revision: number}>(saved.body).revision})
    .expect(200);
  const invitations: Record<string, string> = {};
  for (const recipient of RECIPIENTS) {
    const mail = fixture.outbox.find((m) => m.to === recipient.email && m.invitation);
    expect(mail?.invitation).toBeTruthy();
    invitations[recipient.id] = String(mail?.invitation);
  }
  return {envelopeId, invitations, sender};
};

const setup = async (): Promise<Sent> => {
  const fixture = createFixtureSigningPorts();
  const app = buildApp(fixture);
  return {app, fixture, ...(await sendEnvelope(fixture, app))};
};

/** Verifies the agent as the recipient behind the invitation, replacing any earlier session. */
const verifyAs = async (
  agent: Agent,
  fixture: FixtureSigningPorts,
  invitation: string,
  email: string
): Promise<{envelopeId: string; participantId: string}> => {
  await agent.post("/signing/challenge").send({invitation}).expect(200);
  const code = [...fixture.outbox].reverse().find((m) => m.to === email && m.code)?.code;
  expect(code).toMatch(/^\d{6}$/);
  const verified = await agent.post("/signing/verify").send({code, invitation}).expect(200);
  return unwrap<{envelopeId: string; participantId: string}>(verified.body);
};

const signBody = async (
  agent: Agent,
  spotId: string,
  headers: Record<string, string> = {}
): Promise<Record<string, unknown>> => {
  const review = await agent.post("/signing/review").set(headers).send({}).expect(200);
  const body = unwrap<{digest: string; previewDigest?: string}>(review.body);
  return {
    acceptedDisclosure: true,
    digest: body.digest,
    fields: [{id: spotId, mark: {kind: "typed", text: "Signer"}}],
    intent: true,
    previewDigest: body.previewDigest,
    requestId: `req-${spotId}`,
  };
};

const ownerStatus = async (sent: Sent): Promise<string> => {
  const res = await sent.sender.get(`/signing/${sent.envelopeId}/status`).expect(200);
  return unwrap<{status: string}>(res.body).status;
};

describe("guest decline", () => {
  beforeEach(async () => {
    await setupDb();
  });

  it("lets a verified pending signer decline and ends the envelope permanently", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");

    await ada.post("/signing/decline").send({requestId: "decline-1"}).expect(200);
    expect(await ownerStatus(sent)).toBe("declined");

    // The other signer can no longer sign the ended envelope.
    const bo = supertest.agent(sent.app);
    await verifyAs(bo, sent.fixture, sent.invitations.p2, "bo@example.com").catch(() => undefined);
    const late = await bo.post("/signing/sign").send({
      acceptedDisclosure: true,
      digest: "x",
      fields: [{id: "s-p2", mark: {kind: "typed", text: "Bo"}}],
      intent: true,
      requestId: "late",
    });
    expect(late.status).not.toBe(200);
    expect(late.status).toBeLessThan(500);
    expect(await ownerStatus(sent)).toBe("declined");
  });

  it("treats a repeated decline as the same decision, never a second one", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    const first = await ada.post("/signing/decline").send({requestId: "decline-1"}).expect(200);
    // The ended envelope may also end the session; either way the retry changes nothing.
    const again = await ada.post("/signing/decline").send({requestId: "decline-1"});
    expect([200, 401]).toContain(again.status);
    if (again.status === 200) {
      expect(unwrap(again.body)).toEqual(unwrap(first.body));
    }
    expect(await ownerStatus(sent)).toBe("declined");
  });

  it("refuses a decline from a signer who already signed with 409", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada
      .post("/signing/sign")
      .send(await signBody(ada, "s-p1"))
      .expect(200);
    await ada.post("/signing/decline").send({requestId: "decline-after-sign"}).expect(409);
    expect(await ownerStatus(sent)).toBe("sent");
  });

  it("requires a verified guest session to decline", async () => {
    const sent = await setup();
    const res = await supertest(sent.app).post("/signing/decline").send({requestId: "anon"});
    expect([401, 404]).toContain(res.status);
    expect(await ownerStatus(sent)).toBe("sent");
  });

  it("rejects a decline body that is missing the request id or carries extra keys", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    const missing = await ada.post("/signing/decline").send({});
    expect([400, 422]).toContain(missing.status);
    const extra = await ada
      .post("/signing/decline")
      .send({participantId: "p2", requestId: "decline-extra"});
    expect([400, 422]).toContain(extra.status);
    expect(await ownerStatus(sent)).toBe("sent");
  });
});

describe("stale guest tabs", () => {
  beforeEach(async () => {
    await setupDb();
  });

  it("accepts reads when the tab's envelope and recipient match the session", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    const claims = await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    expect(claims).toEqual({envelopeId: sent.envelopeId, participantId: "p1"});
    await ada
      .post("/signing/review")
      .set({"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p1"})
      .send({})
      .expect(200);
  });

  it("rejects a read naming another recipient with 401", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada
      .post("/signing/review")
      .set({"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p2"})
      .send({})
      .expect(401);
  });

  it("rejects a read naming another envelope with 401", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada
      .post("/signing/review")
      .set({"x-signing-envelope": "000000000000000000000000", "x-signing-participant": "p1"})
      .send({})
      .expect(401);
  });

  it("rejects stale writes after another recipient's verification replaced the shared cookie", async () => {
    const sent = await setup();
    // One browser: both tabs share this cookie jar.
    const browser = supertest.agent(sent.app);
    await verifyAs(browser, sent.fixture, sent.invitations.p1, "ada@example.com");
    const adaTab = {"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p1"};
    const adaSign = await signBody(browser, "s-p1", adaTab);

    await verifyAs(browser, sent.fixture, sent.invitations.p2, "bo@example.com");
    const boTab = {"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p2"};

    // Ada's tab now carries Bo's cookie: every read and write is refused, nothing lands.
    await browser.post("/signing/review").set(adaTab).send({}).expect(401);
    await browser.post("/signing/sign").set(adaTab).send(adaSign).expect(401);
    await browser.post("/signing/decline").set(adaTab).send({requestId: "stale"}).expect(401);
    expect(await ownerStatus(sent)).toBe("sent");

    // Bo's tab still works, and Bo's spot is the only one offered.
    const review = await browser.post("/signing/review").set(boTab).send({}).expect(200);
    const assignments = unwrap<{assignments: {id: string}[]}>(review.body).assignments;
    expect(assignments.map((spot) => spot.id)).toEqual(["s-p2"]);
    await browser
      .post("/signing/sign")
      .set(boTab)
      .send(await signBody(browser, "s-p2", boTab))
      .expect(200);
    // Ada never signed, so the envelope is still waiting on her.
    expect(await ownerStatus(sent)).toBe("sent");
  });
});

describe("frozen review pages for verified guests", () => {
  beforeEach(async () => {
    await setupDb();
  });

  const pagePath = (sent: Sent): string => `/signing/${sent.envelopeId}/retrieve`;

  it("serves the frozen page a cookie session is reviewing, uncached and nonblank", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    const tab = {"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p1"};
    const res = await ada.post(pagePath(sent)).set(tab).send({page: 0}).buffer(true).expect(200);
    expect(res.headers["content-type"]).toContain("image/png");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    const png = PNG.sync.read(res.body as Buffer);
    expect({height: png.height, width: png.width}).toEqual({height: 792, width: 612});
    let inked = 0;
    for (let offset = 0; offset < png.data.length; offset += 4) {
      // The fixture's rectangle is pure blue on a white page.
      if (png.data[offset] < 80 && png.data[offset + 2] > 180) {
        inked += 1;
      }
    }
    expect(inked).toBeGreaterThan(10_000);
    // The same bytes the owner placed fields on.
    const owner = await sent.sender.post(pagePath(sent)).send({page: 0}).buffer(true).expect(200);
    expect(Buffer.compare(owner.body as Buffer, res.body as Buffer)).toBe(0);
  });

  it("serves the page to a native bearer session", async () => {
    const sent = await setup();
    const verifier = "v".repeat(43);
    const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
    const invitation = sent.invitations.p1;
    await supertest(sent.app).post("/signing/challenge").send({codeChallenge, invitation});
    const code = [...sent.fixture.outbox].reverse().find((m) => m.code)?.code;
    const verified = await supertest(sent.app)
      .post("/signing/verify")
      .send({code, codeVerifier: verifier, invitation})
      .expect(200);
    const {bearer} = unwrap<{bearer: string}>(verified.body);
    const res = await supertest(sent.app)
      .post(pagePath(sent))
      .set("Authorization", `Bearer ${bearer}`)
      .send({page: 0})
      .expect(200);
    expect(res.headers["content-type"]).toContain("image/png");
    expect(res.headers["cache-control"]).toContain("no-store");
  });

  it("refuses pages outside the document", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada.post(pagePath(sent)).send({page: 1}).expect(404);
    await ada.post(pagePath(sent)).send({page: 9999}).expect(404);
    await ada.post(pagePath(sent)).send({page: -1}).expect(400);
    await ada.post(pagePath(sent)).send({page: 0.5}).expect(400);
  });

  it("refuses a caller with no session", async () => {
    const sent = await setup();
    const res = await supertest(sent.app).post(pagePath(sent)).send({page: 0}).expect(404);
    expect(res.headers["content-type"]).not.toContain("image/png");
  });

  it("refuses a session verified for another envelope", async () => {
    const sent = await setup();
    const other = await sendEnvelope(sent.fixture, sent.app);
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada.post(`/signing/${other.envelopeId}/retrieve`).send({page: 0}).expect(404);
  });

  it("refuses a tab whose recipient no longer matches the shared cookie", async () => {
    const sent = await setup();
    const browser = supertest.agent(sent.app);
    await verifyAs(browser, sent.fixture, sent.invitations.p1, "ada@example.com");
    await verifyAs(browser, sent.fixture, sent.invitations.p2, "bo@example.com");
    const adaTab = {"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p1"};
    const boTab = {"x-signing-envelope": sent.envelopeId, "x-signing-participant": "p2"};
    await browser.post(pagePath(sent)).set(adaTab).send({page: 0}).expect(404);
    await browser.post(pagePath(sent)).set(boTab).send({page: 0}).expect(200);
  });

  it("stops serving pages once the recipient's session is closed by a decline", async () => {
    const sent = await setup();
    const ada = supertest.agent(sent.app);
    await verifyAs(ada, sent.fixture, sent.invitations.p1, "ada@example.com");
    await ada.post("/signing/decline").send({requestId: "decline-1"}).expect(200);
    await ada.post(pagePath(sent)).send({page: 0}).expect(404);
  });
});
