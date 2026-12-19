import {beforeEach, describe, expect, it} from "bun:test";
import {generateKeyPairSync, sign as signBytes} from "node:crypto";
import type express from "express";
import {PDFDocument, rgb} from "pdf-lib";
import {PNG} from "pngjs";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../../auth";
import {TerrenoApp} from "../../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../../tests";
import type {SigningEvidenceExport} from "../evidence/bundle";
import {prepare} from "../renderer/prepare";
import {SigningApp} from "../signingApp";
import {SigningEnvelope} from "../signingEnvelope";
import {createFixtureSigningPorts, type FixtureSigningPorts} from "../tests/fixturePorts";
import {verifyExport} from "../verifier/verify";

// Contract under test: a host wired like production (real renderer, asymmetric signer) produces
// an owner export that the offline verifier accepts with nothing but the pinned public key, and
// rejects once any sealed part is changed. Recipients get only their own receipt.

const KEY_ID = "host-key-1";

interface World {
  app: express.Application;
  fixture: FixtureSigningPorts;
  trustedKeys: Record<string, string>;
}

const buildWorld = (options: {maxAttemptsPerIp?: number} = {}): World => {
  const fixture = createFixtureSigningPorts();
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  const storage = fixture.ports.storage;
  const ports = {
    ...fixture.ports,
    renderer: {
      prepare: async ({envelopeId}: {envelopeId: string}) => {
        const prepared = await prepare({envelopeId, storage});
        return {
          pages: prepared.pages.map(({height, sha256, width}) => ({height, sha256, width})),
        };
      },
    },
    signer: {
      sign: async (digest: string) => ({
        keyId: KEY_ID,
        signature: signBytes(null, Buffer.from(digest), privateKey).toString("base64"),
      }),
    },
  };
  const terreno = new TerrenoApp({
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  });
  terreno.register(new SigningApp({...options, ports}));
  return {
    app: terreno.build(),
    fixture,
    trustedKeys: {[KEY_ID]: publicKey.export({format: "pem", type: "spki"}).toString()},
  };
};

const twoPagePdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  for (const [width, height] of [
    [200, 160],
    [120, 300],
  ]) {
    const page = doc.addPage([width, height]);
    page.drawRectangle({color: rgb(0.85, 0.9, 1), height, width, x: 0, y: 0});
  }
  return Buffer.from(await doc.save());
};

const drawnPng = (): string => {
  const png = new PNG({height: 20, width: 60});
  for (let i = 0; i < 60 * 20; i += 1) {
    png.data.set([0, 120, 0, 255], i * 4);
  }
  return PNG.sync.write(png).toString("base64");
};

const PARTICIPANTS = [
  {email: "ann@example.com", id: "p1", name: "Ann Lee"},
  {email: "bo@example.com", id: "p2", name: "Bo Chen"},
];
const SPOTS = [
  {h: 0.125, id: "s1", page: 0, participantId: "p1", type: "signature", w: 0.4, x: 0.1, y: 0.1},
  {h: 0.125, id: "s2", page: 0, participantId: "p1", type: "date", w: 0.4, x: 0.1, y: 0.5},
  {h: 0.1, id: "s3", page: 1, participantId: "p2", type: "signature", w: 0.5, x: 0.25, y: 0.7},
  {h: 0.1, id: "s4", page: 1, participantId: "p2", type: "text", w: 0.5, x: 0.25, y: 0.2},
];
const MARKS: Record<string, {kind: string; png?: string; text?: string}> = {
  s1: {kind: "drawn", png: drawnPng()},
  s2: {kind: "value", text: "2026-12-18"},
  s3: {kind: "typed", text: "Bo Chen"},
  s4: {kind: "value", text: "CEO"},
};

type Agent = ReturnType<typeof supertest.agent>;

const sendEnvelope = async (world: World): Promise<{id: string; sender: Agent}> => {
  const sender = await authAsUser(world.app, "admin");
  const started = await sender.post("/signing/start").send({}).expect(200);
  const id: string = started.body.data.id;
  await world.fixture.stageUpload(id, await twoPagePdf());
  const prepared = await sender.post(`/signing/${id}/prepare`).send({revision: 0}).expect(200);
  const saved = await sender
    .post(`/signing/${id}/saveDraft`)
    .send({participants: PARTICIPANTS, revision: prepared.body.data.revision, spots: SPOTS})
    .expect(200);
  await sender.post(`/signing/${id}/send`).send({revision: saved.body.data.revision}).expect(200);
  return {id, sender};
};

const verifyGuest = async (world: World, email: string): Promise<Agent> => {
  const invitation = [...world.fixture.outbox]
    .reverse()
    .find((mail) => mail.to === email && mail.invitation)?.invitation;
  const guest = supertest.agent(world.app);
  await guest.post("/signing/challenge").send({invitation}).expect(200);
  const code = [...world.fixture.outbox]
    .reverse()
    .find((mail) => mail.to === email && mail.code)?.code;
  await guest.post("/signing/verify").send({code, invitation}).expect(200);
  return guest;
};

const signAs = async (world: World, participantId: string): Promise<Agent> => {
  const email = PARTICIPANTS.find((p) => p.id === participantId)?.email as string;
  const guest = await verifyGuest(world, email);
  const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
  await guest
    .post("/signing/sign")
    .send({
      acceptedDisclosure: true,
      digest: review.digest,
      fields: SPOTS.filter((spot) => spot.participantId === participantId).map((spot) => ({
        id: spot.id,
        mark: MARKS[spot.id],
      })),
      intent: true,
      previewDigest: review.previewDigest,
      requestId: `req-${participantId}`,
    })
    .expect(200);
  return guest;
};

const exportEvidence = async (sender: Agent, id: string): Promise<SigningEvidenceExport> => {
  const res = await sender.post(`/signing/${id}/retrieve`).send({kind: "evidence"}).expect(200);
  return res.body as SigningEvidenceExport;
};

describe("owner evidence export", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.collection.deleteMany({});
  });

  it("verifies offline against the pinned key, for drawn, typed, date and text fields", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    await signAs(world, "p2");
    await signAs(world, "p1");

    const exported = await exportEvidence(sender, id);
    expect(await verifyExport(exported, world.trustedKeys)).toEqual({ok: true});
    // Every page and every field appearance travels in the export.
    expect(exported.reviewPages).toHaveLength(2);
    expect(exported.finalPages).toHaveLength(2);
    expect(Object.keys(exported.marks).sort()).toEqual(["s1", "s2", "s3", "s4"]);
    expect(exported.decisions.map((d) => d.participantId)).toEqual(["p2", "p1"]);
    expect(exported.certificate).toContain("Bo Chen");
    // The export survives a JSON round trip to disk, as a downloaded file does.
    const reread = JSON.parse(JSON.stringify(exported)) as SigningEvidenceExport;
    expect(await verifyExport(reread, world.trustedKeys)).toEqual({ok: true});
  });

  it("fails verification with a named reason once the export is changed or the key is not pinned", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    await signAs(world, "p1");
    await signAs(world, "p2");
    const exported = await exportEvidence(sender, id);

    const other = generateKeyPairSync("ed25519")
      .publicKey.export({format: "pem", type: "spki"})
      .toString();
    expect(await verifyExport(exported, {})).toEqual({ok: false, reason: "untrusted-key"});
    expect(await verifyExport(exported, {[KEY_ID]: other})).toEqual({
      ok: false,
      reason: "seal-invalid",
    });

    const swappedFinal = {...exported, final: exported.original};
    expect(await verifyExport(swappedFinal, world.trustedKeys)).toEqual({
      ok: false,
      reason: "artifact-swapped",
    });
    const forged = {...exported, certificate: `${exported.certificate}\nSigned by Eve`};
    expect(await verifyExport(forged, world.trustedKeys)).toEqual({
      ok: false,
      reason: "certificate-forged",
    });
    const reassigned = {
      ...exported,
      frozenCanonical: exported.frozenCanonical.replace("ann@example.com", "eve@example.com"),
    };
    expect(await verifyExport(reassigned, world.trustedKeys)).toEqual({
      ok: false,
      reason: "frozen-digest-mismatch",
    });
    const dropped = {...exported, events: exported.events.slice(1)};
    expect((await verifyExport(dropped, world.trustedKeys)).ok).toBe(false);
    const malformed = {...exported, marks: undefined} as unknown as SigningEvidenceExport;
    expect(await verifyExport(malformed, world.trustedKeys)).toEqual({
      ok: false,
      reason: "malformed-bundle",
    });
  });

  it("gives a recipient only their own receipt and never the owner's evidence", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    await signAs(world, "p1");
    await signAs(world, "p2");
    const exported = await exportEvidence(sender, id);

    const ann = await verifyGuest(world, "ann@example.com");
    const receipt = await ann.post(`/signing/${id}/retrieve`).send({kind: "receipt"}).expect(200);
    const body = JSON.parse(Buffer.from(receipt.body).toString("utf8")) as {
      decision: {digest: string; participantId: string};
      manifestDigest: string;
    };
    expect(body.decision.participantId).toBe("p1");
    expect(body.manifestDigest).toBe(exported.manifest.digest);
    const bo = exported.decisions.find((d) => d.participantId === "p2");
    expect(JSON.stringify(body)).not.toContain(bo?.digest as string);
    expect(JSON.stringify(body)).not.toContain("bo@example.com");
    await ann.post(`/signing/${id}/retrieve`).send({kind: "evidence"}).expect(404);
  });
});

describe("per-IP guest allowance", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.collection.deleteMany({});
  });

  it("refuses guest calls past the host's allowance and lets the default pass the same calls", async () => {
    const strict = buildWorld({maxAttemptsPerIp: 2});
    await sendEnvelope(strict);
    // Challenge and verify use the allowance of two; the next recipient from the address waits.
    await verifyGuest(strict, PARTICIPANTS[0].email);
    const invitation = strict.fixture.outbox.find(
      (mail) => mail.to === PARTICIPANTS[1].email && mail.invitation
    )?.invitation;
    await supertest(strict.app).post("/signing/challenge").send({invitation}).expect(429);

    const standard = buildWorld();
    await sendEnvelope(standard);
    await verifyGuest(standard, PARTICIPANTS[0].email);
    await verifyGuest(standard, PARTICIPANTS[1].email);
  });

  it("rejects an allowance that is not a positive whole number", () => {
    const {ports} = createFixtureSigningPorts();
    expect(() => new SigningApp({maxAttemptsPerIp: 0, ports})).toThrow(/maxAttemptsPerIp/);
    expect(() => new SigningApp({maxAttemptsPerIp: 1.5, ports})).toThrow(/maxAttemptsPerIp/);
  });
});

describe("recipient access right after completion", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.collection.deleteMany({});
  });

  it("lets the last signer download the final copy on the session they signed with", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    await signAs(world, "p1");
    const last = await signAs(world, "p2");
    const copy = await last.post(`/signing/${id}/retrieve`).send({kind: "final"}).expect(200);
    expect(copy.headers["content-type"]).toContain("application/pdf");
    expect(Buffer.from(copy.body).subarray(0, 5).toString()).toBe("%PDF-");

    // An owner resend still ends that session and replaces the retrieval link.
    await sender.post(`/signing/${id}/resend`).send({participantId: "p2"}).expect(200);
    await last.post(`/signing/${id}/retrieve`).send({kind: "final"}).expect(401);
  });
});

describe("guest session on a closed envelope", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.collection.deleteMany({});
  });

  it("answers 409 to a verified recipient after the sender voids, and never accepts a signature", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    const guest = await verifyGuest(world, "bo@example.com");
    const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
    await sender.post(`/signing/${id}/void`).send({}).expect(200);

    await guest.post("/signing/review").send({}).expect(409);
    await guest
      .post("/signing/sign")
      .send({
        acceptedDisclosure: true,
        digest: review.digest,
        fields: [
          {id: "s3", mark: MARKS.s3},
          {id: "s4", mark: MARKS.s4},
        ],
        intent: true,
        previewDigest: review.previewDigest,
        requestId: "req-after-void",
      })
      .expect(409);
    const stored = await SigningEnvelope.findExactlyOne({_id: id});
    expect(stored.status).toBe("voided");
    expect(stored.marks).toEqual([]);
    // A caller with no session still learns nothing.
    await supertest(world.app).post("/signing/review").send({}).expect(401);
  });
});
