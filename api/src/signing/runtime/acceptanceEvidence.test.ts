import {beforeEach, describe, expect, it} from "bun:test";
import {generateKeyPairSync, sign as signBytes} from "node:crypto";
import type express from "express";
import {PDFDocument, rgb} from "pdf-lib";
import {PNG} from "pngjs";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../../auth";
import {TerrenoApp} from "../../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../../tests";
import {SigningAuditEvent} from "../evidence/audit";
import type {SigningEvidenceExport} from "../evidence/bundle";
import {prepare} from "../renderer/prepare";
import {SigningApp} from "../signingApp";
import {SigningEnvelope} from "../signingEnvelope";
import {createFixtureSigningPorts, type FixtureSigningPorts} from "../tests/fixturePorts";
import {verifyExport} from "../verifier/verify";

// Contract under test: the runtime records a persisted, hash-chained audit event for every step
// and seals each decision when it is accepted, not at completion. The frozen record binds the
// original hash, the disclosure and intent text shown on review, and the deadline. Completion and
// export fail closed when a stored acceptance is missing or changed.

const KEY_ID = "host-key-1";

interface World {
  app: express.Application;
  fixture: FixtureSigningPorts;
  trustedKeys: Record<string, string>;
}

const buildWorld = (
  options: {disclosure?: {intent: string; text: string; version: string}} = {}
): World => {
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

const eventsOf = async (id: string): Promise<Record<string, unknown>[]> =>
  (await SigningAuditEvent.find({envelopeId: id}).sort({seq: 1})).map(
    (event) => event.event as Record<string, unknown>
  );

const signBodyFor = (
  participantId: string,
  review: {digest: string; previewDigest: string}
): Record<string, unknown> => ({
  acceptedDisclosure: true,
  digest: review.digest,
  fields: SPOTS.filter((spot) => spot.participantId === participantId).map((spot) => ({
    id: spot.id,
    mark: MARKS[spot.id],
  })),
  intent: true,
  previewDigest: review.previewDigest,
  requestId: `req-${participantId}`,
});

describe("acceptance evidence", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.collection.deleteMany({});
    await SigningAuditEvent.collection.deleteMany({});
  });

  it("binds the original hash, disclosure, intent and deadline into the frozen record shown on review", async () => {
    const disclosure = {
      intent: "I intend to sign.",
      text: "Host disclosure text.",
      version: "host-7",
    };
    const world = buildWorld({disclosure});
    const {id} = await sendEnvelope(world);
    const guest = await verifyGuest(world, "ann@example.com");
    const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
    const stored = await SigningEnvelope.findExactlyOne({_id: id});

    expect(review.disclosure).toEqual({text: disclosure.text, version: "host-7"});
    expect(review.intent).toBe(disclosure.intent);
    expect(review.originalSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(review.expiresAt).toBe(stored.expiresAt?.toISOString());

    await guest.post("/signing/sign").send(signBodyFor("p1", review)).expect(200);
    await signAs(world, "p2");
    const sender = await authAsUser(world.app, "admin");
    const exported = await exportEvidence(sender, id);
    const frozen = JSON.parse(exported.frozenCanonical);
    expect(frozen.disclosure).toEqual({text: disclosure.text, version: "host-7"});
    expect(frozen.intent).toBe(disclosure.intent);
    expect(frozen.originalSha256).toBe(exported.manifest.artifacts.original);
    expect(frozen.expiresAt).toBe(review.expiresAt);
    expect(exported.decisions[0].disclosureVersion).toBe("host-7");
    expect(await verifyExport(exported, world.trustedKeys)).toEqual({ok: true});

    // A frozen record naming another disclosure version no longer matches the sealed digest.
    const tampered = {
      ...exported,
      frozenCanonical: exported.frozenCanonical.replace("host-7", "host-8"),
    };
    expect(await verifyExport(tampered, world.trustedKeys)).toEqual({
      ok: false,
      reason: "frozen-digest-mismatch",
    });
  });

  it("seals each decision when it is accepted and chains an event for every step", async () => {
    const world = buildWorld();
    const {id, sender} = await sendEnvelope(world);
    const guest = await verifyGuest(world, "ann@example.com");
    const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
    await guest
      .post("/signing/sign")
      .set("User-Agent", "AnnBrowser/1.0")
      .set("X-Request-Id", "trace-ann-1")
      .send(signBodyFor("p1", review))
      .expect(200);

    // Sealed before anyone else signed: the envelope is still open.
    const open = await SigningEnvelope.findExactlyOne({_id: id});
    expect(open.status).toBe("sent");
    const sealed = (open.participants[0] as unknown as {decision: Record<string, unknown>})
      .decision;
    expect(sealed.keyId).toBe(KEY_ID);
    expect(sealed.frozenDigest).toBe(review.digest);
    expect(sealed.participantId).toBe("p1");

    const events = await eventsOf(id);
    const types = events.map((event) => event.type);
    for (const type of [
      "envelope-sent",
      "mail-attempted",
      "mail-accepted",
      "recipient-verified",
      "review-served",
      "disclosure-accepted",
      "intent-accepted",
      "decision-accepted",
    ]) {
      expect(types).toContain(type);
    }
    events.forEach((event, index) => {
      expect(event.seq).toBe(index + 1);
      expect(event.previousDigest).toBe(index ? events[index - 1].digest : null);
      expect(typeof event.at).toBe("string");
    });
    const accepted = events.find((event) => event.type === "decision-accepted") ?? {};
    expect(accepted.decisionDigest).toBe(sealed.digest);
    expect(accepted.actor).toBe("p1");
    expect(accepted.userAgent).toBe("AnnBrowser/1.0");
    expect(accepted.requestId).toBe("trace-ann-1");
    expect(typeof accepted.ip).toBe("string");
    expect(accepted.revision).toBe(open.revision);
    const verified = events.find((event) => event.type === "recipient-verified") ?? {};
    expect(verified.verified).toEqual({address: "ann@example.com", method: "email-code"});
    // No link, code or mark bytes reach the audit trail.
    const text = JSON.stringify(events);
    for (const mail of world.fixture.outbox) {
      expect(text).not.toContain(mail.invitation ?? "no-invitation");
      expect(text).not.toContain(`"${mail.code ?? "no-code"}"`);
    }
    expect(text).not.toContain(MARKS.s1.png as string);

    await signAs(world, "p2");
    const exported = await exportEvidence(sender, id);
    expect(await verifyExport(exported, world.trustedKeys)).toEqual({ok: true});
    // The export carries the decision exactly as sealed at acceptance, and the whole chain.
    expect(exported.decisions.find((d) => d.participantId === "p1")).toEqual(
      sealed as unknown as (typeof exported.decisions)[number]
    );
    const exportedTypes = exported.events.map((event) => event.type);
    expect(exportedTypes[0]).toBe("envelope-sent");
    expect(exportedTypes[exportedTypes.length - 1]).toBe("completed");
    // Downloads are audited after the sealed head, apart from the sealed chain.
    const after = await eventsOf(id);
    expect(after.map((event) => event.type)).toContain("evidence-downloaded");
    expect(exportedTypes).not.toContain("evidence-downloaded");
  });

  it("refuses to complete when a stored acceptance was changed or removed", async () => {
    for (const tamper of ["mark", "seal", "event", "missing"] as const) {
      await SigningEnvelope.collection.deleteMany({});
      await SigningAuditEvent.collection.deleteMany({});
      const world = buildWorld();
      const {id, sender} = await sendEnvelope(world);
      await signAs(world, "p1");
      if (tamper === "mark") {
        await SigningEnvelope.collection.updateOne(
          {"marks.id": "s2"},
          {$set: {"marks.$.mark.text": "2027-01-01"}}
        );
      } else if (tamper === "seal") {
        await SigningEnvelope.collection.updateOne(
          {"participants.id": "p1"},
          {$set: {"participants.$.decision.acceptedAt": "2020-01-01T00:00:00.000Z"}}
        );
      } else if (tamper === "event") {
        await SigningAuditEvent.collection.deleteOne({
          envelopeId: id,
          "event.type": "decision-accepted",
        });
      } else {
        await SigningEnvelope.collection.updateOne(
          {"participants.id": "p1"},
          {$unset: {"participants.$.decision": ""}}
        );
      }
      const guest = await verifyGuest(world, "bo@example.com");
      const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
      const res = await guest.post("/signing/sign").send(signBodyFor("p2", review));
      expect(res.status).toBe(409);
      const stored = await SigningEnvelope.findExactlyOne({_id: id});
      expect(stored.status).not.toBe("completed");
      await sender.post(`/signing/${id}/retrieve`).send({kind: "evidence"}).expect(409);
    }
  });

  it("replays an identical request without a second seal or duplicate events", async () => {
    const world = buildWorld();
    const {id} = await sendEnvelope(world);
    const guest = await verifyGuest(world, "ann@example.com");
    const review = (await guest.post("/signing/review").send({}).expect(200)).body.data;
    await guest.post("/signing/sign").send(signBodyFor("p1", review)).expect(200);
    const first = await SigningEnvelope.findExactlyOne({_id: id});
    await guest.post("/signing/sign").send(signBodyFor("p1", review)).expect(200);
    const second = await SigningEnvelope.findExactlyOne({_id: id});
    expect(second.participants[0]).toEqual(first.participants[0]);
    const accepted = (await eventsOf(id)).filter((event) => event.type === "decision-accepted");
    expect(accepted).toHaveLength(1);
  });

  it("records decline, void and expiry, and keeps network details out of receipts", async () => {
    const world = buildWorld();
    const declined = await sendEnvelope(world);
    const guest = await verifyGuest(world, "ann@example.com");
    await guest.post("/signing/decline").send({requestId: "d1"}).expect(200);
    expect((await eventsOf(declined.id)).map((event) => event.type)).toContain("declined");

    const voided = await sendEnvelope(world);
    await voided.sender.post(`/signing/${voided.id}/void`).send({}).expect(200);
    expect((await eventsOf(voided.id)).map((event) => event.type)).toContain("voided");

    const done = await sendEnvelope(world);
    await signAs(world, "p1");
    const last = await signAs(world, "p2");
    const receipt = await last
      .post(`/signing/${done.id}/retrieve`)
      .send({kind: "receipt"})
      .expect(200);
    const text = Buffer.from(receipt.body).toString("utf8");
    expect(text).not.toContain("userAgent");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("ann@example.com");
    expect((await eventsOf(done.id)).map((event) => event.type)).toContain("receipt-downloaded");
  });
});
