import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import type supertest from "supertest";

import type {UserModel as AuthUserModel} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import type {SigningAppOptions, SigningPorts} from "./contracts";
import {SigningApp} from "./signingApp";
import {createFixtureSigningPorts, FIXTURE_PDF} from "./tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;

type Agent = ReturnType<typeof supertest.agent>;

interface SpotInput {
  h: number;
  id: string;
  label: string;
  page: number;
  participantId: string;
  type: string;
  w: number;
  x: number;
  y: number;
}

const signatureSpot = (id: string, participantId: string, y = 0.1): SpotInput => ({
  h: 0.1,
  id,
  label: "Signature",
  page: 0,
  participantId,
  type: "signature",
  w: 0.3,
  x: 0.1,
  y,
});

const twoParticipants = [
  {email: "ann@example.com", id: "p1", name: "Ann"},
  {email: "bo@example.com", id: "p2", name: "Bo"},
];

const body = (res: {body: {data?: unknown}}): Record<string, unknown> =>
  (res.body.data ?? res.body) as Record<string, unknown>;

// Mirrors every storage write so tests can see which objects exist and what bytes they hold.
const buildHarness = (options: SigningAppOptions = {}) => {
  const fixture = createFixtureSigningPorts();
  const writes: {bytes: Buffer; key: string}[] = [];
  const realPut = fixture.ports.storage.put;
  fixture.ports.storage.put = async (key: string, bytes: Buffer): Promise<void> => {
    writes.push({bytes: Buffer.from(bytes), key});
    await realPut(key, bytes);
  };
  const ports: SigningPorts = fixture.ports;
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(new SigningApp({...options, ports}));
  const app: express.Application = terreno.build();
  return {app, fixture, writes};
};

const preparedDraft = async (
  sender: Agent,
  fixture: ReturnType<typeof createFixtureSigningPorts>
): Promise<{id: string; revision: number}> => {
  const started = await sender.post("/signing/start").send({}).expect(200);
  const id = body(started).id as string;
  await fixture.stageUpload(id, FIXTURE_PDF);
  const prepared = await sender.post(`/signing/${id}/prepare`).send({revision: 0}).expect(200);
  return {id, revision: body(prepared).revision as number};
};

const save = (
  sender: Agent,
  id: string,
  revision: number,
  participants: unknown[],
  spots: unknown[]
): supertest.Test => sender.post(`/signing/${id}/saveDraft`).send({participants, revision, spots});

const invitations = (fixture: ReturnType<typeof createFixtureSigningPorts>): string[] =>
  fixture.outbox.filter((mail) => mail.invitation).map((mail) => mail.to);

describe("signing envelope drafts", () => {
  beforeEach(async () => {
    await setupDb();
  });

  it("rejects start when uploads are disabled for the host", async () => {
    const {app} = buildHarness({fileUploadsEnabled: false} as SigningAppOptions);
    const sender = await authAsUser(app, "admin");
    await sender.post("/signing/start").send({}).expect(403);
  });

  it("hides another owner's draft from every sender action", async () => {
    const {app, fixture} = buildHarness();
    const owner = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(owner, fixture);
    await save(owner, id, revision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(200);

    const stranger = await authAsUser(app, "notAdmin");
    await save(
      stranger,
      id,
      revision + 1,
      [twoParticipants[0]],
      [signatureSpot("s1", "p1")]
    ).expect(404);
    await stranger.get(`/signing/${id}/draft`).expect(404);
    await stranger
      .post(`/signing/${id}/send`)
      .send({revision: revision + 1})
      .expect(404);
    expect(invitations(fixture)).toEqual([]);
  });

  it("rejects a stale revision on saveDraft and send with 409", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    await save(sender, id, revision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(200);

    await save(sender, id, revision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(409);
    await sender.post(`/signing/${id}/send`).send({revision}).expect(409);
    expect(invitations(fixture)).toEqual([]);
  });

  it("rejects an unknown field type with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const spot = {...signatureSpot("s1", "p1"), type: "checkbox"};
    await save(sender, id, revision, [twoParticipants[0]], [spot]).expect(422);
  });

  it("accepts signature, initials, date and text field types", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const spots = [
      signatureSpot("s1", "p1", 0.1),
      {...signatureSpot("s2", "p1", 0.25), type: "initials"},
      {...signatureSpot("s3", "p1", 0.4), type: "date"},
      {...signatureSpot("s4", "p1", 0.55), type: "text"},
    ];
    await save(sender, id, revision, [twoParticipants[0]], spots).expect(200);
  });

  it("rejects a signer who only has a date spot with 422 on send", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const dateOnly = {...signatureSpot("s1", "p1"), type: "date"};
    const saved = await save(sender, id, revision, [twoParticipants[0]], [dateOnly]);
    // The sender may save an incomplete draft, but it can never be sent.
    expect([200, 422]).toContain(saved.status);
    const current = await sender.get(`/signing/${id}/draft`);
    await sender
      .post(`/signing/${id}/send`)
      .send({revision: body(current).revision})
      .expect(422);
    expect(invitations(fixture)).toEqual([]);
  });

  it("rejects a participant with no spots on send with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const saved = await save(sender, id, revision, twoParticipants, [signatureSpot("s1", "p1")]);
    expect([200, 422]).toContain(saved.status);
    const current = await sender.get(`/signing/${id}/draft`);
    await sender
      .post(`/signing/${id}/send`)
      .send({revision: body(current).revision})
      .expect(422);
    expect(invitations(fixture)).toEqual([]);
  });

  it("rejects a draft with no spots on send with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    await sender.post(`/signing/${id}/send`).send({revision}).expect(422);
    expect(invitations(fixture)).toEqual([]);
  });

  it("rejects intersecting spots with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const spots = [signatureSpot("s1", "p1", 0.1), {...signatureSpot("s2", "p2", 0.15), x: 0.2}];
    await save(sender, id, revision, twoParticipants, spots).expect(422);
  });

  it("allows spots that only touch at an edge", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const spots = [signatureSpot("s1", "p1", 0.1), signatureSpot("s2", "p2", 0.2)];
    await save(sender, id, revision, twoParticipants, spots).expect(200);
  });

  it("rejects spots outside the page and on pages that do not exist with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const overflow = {...signatureSpot("s1", "p1"), x: 0.8};
    await save(sender, id, revision, [twoParticipants[0]], [overflow]).expect(422);
    const missingPage = {...signatureSpot("s1", "p1"), page: 3};
    await save(sender, id, revision, [twoParticipants[0]], [missingPage]).expect(422);
  });

  it("rejects a spot assigned to an unknown participant with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    await save(sender, id, revision, [twoParticipants[0]], [signatureSpot("s1", "ghost")]).expect(
      422
    );
  });

  it("rejects duplicate emails, ignoring case, with 422", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const participants = [
      {email: "same@example.com", id: "p1", name: "One"},
      {email: "Same@Example.com", id: "p2", name: "Two"},
    ];
    const spots = [signatureSpot("s1", "p1", 0.1), signatureSpot("s2", "p2", 0.3)];
    await save(sender, id, revision, participants, spots).expect(422);
  });

  it("sends a valid draft once, with one invitation per recipient", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    const spots = [signatureSpot("s1", "p1", 0.1), signatureSpot("s2", "p2", 0.3)];
    await save(sender, id, revision, twoParticipants, spots).expect(200);
    const current = await sender.get(`/signing/${id}/draft`).expect(200);
    const sendRevision = body(current).revision;

    const [first, second] = await Promise.all([
      sender.post(`/signing/${id}/send`).send({revision: sendRevision}),
      sender.post(`/signing/${id}/send`).send({revision: sendRevision}),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(invitations(fixture).sort()).toEqual(["ann@example.com", "bo@example.com"]);

    const status = await sender.get(`/signing/${id}/status`).expect(200);
    expect(body(status).status).toBe("sent");
    await sender.post(`/signing/${id}/send`).send({revision: sendRevision}).expect(409);
    expect(invitations(fixture)).toHaveLength(2);
  });

  it("refuses edits and re-preparation once sent", async () => {
    const {app, fixture} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    await save(sender, id, revision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(200);
    const current = await sender.get(`/signing/${id}/draft`).expect(200);
    const sendRevision = body(current).revision as number;
    await sender.post(`/signing/${id}/send`).send({revision: sendRevision}).expect(200);

    await save(sender, id, sendRevision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(
      409
    );
    await sender.post(`/signing/${id}/prepare`).send({revision: sendRevision}).expect(409);
  });

  it("keeps the sent bytes when the staged upload is replaced afterwards", async () => {
    const {app, fixture, writes} = buildHarness();
    const sender = await authAsUser(app, "admin");
    const {id, revision} = await preparedDraft(sender, fixture);
    await save(sender, id, revision, [twoParticipants[0]], [signatureSpot("s1", "p1")]).expect(200);
    const current = await sender.get(`/signing/${id}/draft`).expect(200);
    await sender
      .post(`/signing/${id}/send`)
      .send({revision: body(current).revision})
      .expect(200);

    // Send froze a private copy of the original under a key other than the staging key.
    const frozen = writes.filter(
      (write) => write.key !== `staging/${id}` && write.bytes.equals(FIXTURE_PDF)
    );
    expect(frozen.length).toBeGreaterThan(0);

    const replacement = Buffer.from("%PDF-1.4\nreplacement\n%%EOF\n");
    await fixture.stageUpload(id, replacement);
    for (const copy of frozen) {
      expect(fixture.readStored(copy.key)?.equals(FIXTURE_PDF)).toBe(true);
    }
  });
});
