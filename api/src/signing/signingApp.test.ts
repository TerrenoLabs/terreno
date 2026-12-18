import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {SigningApp} from "./signingApp";
import {
  createFixtureSigningPorts,
  FIXTURE_PDF,
  type FixtureSigningPorts,
} from "./tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;

const buildApp = (fixture?: FixtureSigningPorts): express.Application => {
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  if (fixture) {
    terreno.register(new SigningApp({ports: fixture.ports}));
  }
  return terreno.build();
};

describe("SigningApp tracer", () => {
  beforeEach(async () => {
    await setupDb();
  });

  it("carries one fixture from upload to a marked page and a readable receipt", async () => {
    const fixture = createFixtureSigningPorts();
    const app = buildApp(fixture);
    const sender = await authAsUser(app, "admin");

    const started = await sender.post("/signing/start").send({}).expect(200);
    const envelopeId: string = started.body.data?.id ?? started.body.id;
    expect(typeof envelopeId).toBe("string");
    await fixture.stageUpload(envelopeId, FIXTURE_PDF);

    const prepared = await sender
      .post(`/signing/${envelopeId}/prepare`)
      .send({revision: 0})
      .expect(200);
    const draft = prepared.body.data ?? prepared.body;
    expect(draft.pages).toEqual([{height: 792, width: 612}]);

    await sender
      .post(`/signing/${envelopeId}/saveDraft`)
      .send({
        participants: [{email: "Signer@Example.com", id: "p1", name: "Sam Signer"}],
        revision: draft.revision,
        spots: [
          {
            h: 0.1,
            id: "s1",
            label: "Signature",
            page: 0,
            participantId: "p1",
            type: "signature",
            w: 0.3,
            x: 0.1,
            y: 0.8,
          },
        ],
      })
      .expect(200);
    const saved = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
    const savedDraft = saved.body.data ?? saved.body;
    expect(savedDraft.participants).toHaveLength(1);
    expect(savedDraft.participants[0].email).toBe("signer@example.com");
    expect(savedDraft.spots[0].id).toBe("s1");

    await sender
      .post(`/signing/${envelopeId}/send`)
      .send({revision: savedDraft.revision})
      .expect(200);

    // Exactly one invitation reaches the mail port, addressed to the frozen mailbox.
    const invitation = fixture.outbox.find((mail) => mail.invitation);
    expect(invitation?.to).toBe("signer@example.com");

    const guest = supertest.agent(app);
    await guest.post("/signing/challenge").send({invitation: invitation?.invitation}).expect(200);
    const codeMail = fixture.outbox.find((mail) => mail.code);
    expect(codeMail?.code).toMatch(/^\d{6}$/);
    const verified = await guest
      .post("/signing/verify")
      .send({code: codeMail?.code, invitation: invitation?.invitation})
      .expect(200);
    const verifiedBody = verified.body.data ?? verified.body;
    expect(verifiedBody.envelopeId).toBe(envelopeId);
    expect(verifiedBody.participantId).toBe("p1");

    const review = await guest.post("/signing/review").send({}).expect(200);
    const reviewBody = review.body.data ?? review.body;
    expect(reviewBody.pages).toHaveLength(1);
    expect(reviewBody.assignments.map((spot: {id: string}) => spot.id)).toEqual(["s1"]);

    await guest
      .post("/signing/sign")
      .send({
        acceptedDisclosure: true,
        digest: reviewBody.digest,
        fields: [{id: "s1", mark: {kind: "typed", text: "Sam Signer"}}],
        intent: true,
        previewDigest: reviewBody.previewDigest,
        requestId: "req-1",
      })
      .expect(200);

    const status = await sender.get(`/signing/${envelopeId}/status`).expect(200);
    expect((status.body.data ?? status.body).status).toMatch(/^(finalizing|completed)$/);

    // The sealed output records the signer's mark against spot s1 on page 0.
    const sealed = fixture.readStored(`final/${envelopeId}`);
    expect(sealed).toBeDefined();
    const sealedDoc = JSON.parse(sealed?.toString("utf8") ?? "{}") as {marks?: unknown[]};
    expect(sealedDoc.marks).toHaveLength(1);
    const markJson = JSON.stringify(sealedDoc.marks?.[0]);
    expect(markJson).toContain("s1");
    expect(markJson).toContain("Sam Signer");

    const receipt = await sender
      .post(`/signing/${envelopeId}/retrieve`)
      .send({kind: "receipt"})
      .expect(200);
    expect(receipt.headers["cache-control"]).toContain("no-store");
    expect(receipt.body.toString?.() ?? JSON.stringify(receipt.body)).toContain(
      "signer@example.com"
    );
  });

  it("does not expose any /signing route unless SigningApp is registered", async () => {
    const app = buildApp();
    const sender = await authAsUser(app, "admin");
    await sender.post("/signing/start").send({}).expect(404);
    await supertest(app).post("/signing/challenge").send({}).expect(404);
  });

  it("requires authentication to start an envelope", async () => {
    const app = buildApp(createFixtureSigningPorts());
    await supertest(app).post("/signing/start").send({}).expect(401);
  });

  it("fails closed at registration when a production adapter is missing", () => {
    const {ports} = createFixtureSigningPorts();
    for (const missing of ["storage", "renderer", "signer", "mail", "jobs"]) {
      const partial = {...(ports as unknown as Record<string, unknown>)};
      delete partial[missing];
      expect(() =>
        new TerrenoApp({skipListen: true, userModel: typedUserModel})
          .register(new SigningApp({ports: partial as unknown as typeof ports}))
          .build()
      ).toThrow();
    }
    expect(() =>
      new TerrenoApp({skipListen: true, userModel: typedUserModel})
        .register(new SigningApp({}))
        .build()
    ).toThrow();
  });
});
