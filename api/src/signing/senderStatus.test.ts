import {beforeEach, describe, expect, it} from "bun:test";
import {DateTime} from "luxon";
import mongoose from "mongoose";

import type {UserModel as AuthUserModel} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {review, sign} from "./decisions";
import {SigningApp} from "./signingApp";
import {SigningEnvelope} from "./signingEnvelope";
import {createFixtureSigningPorts, FIXTURE_PDF} from "./tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;

type Agent = Awaited<ReturnType<typeof authAsUser>>;

// 1x1 transparent PNG
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const unwrap = (res: {body: {data?: unknown}}): Record<string, unknown> =>
  (res.body.data ?? res.body) as Record<string, unknown>;

interface StatusParticipant {
  deliveryFailed: boolean;
  id: string;
  name: string;
  signed: boolean;
}

interface StatusBody {
  participants: StatusParticipant[];
  retrying: boolean;
  status: string;
}

interface Sent {
  id: string;
  sender: Agent;
}

const ann = {email: "ann@example.com", id: "p1", name: "Ann"};
const bo = {email: "bo@example.com", id: "p2", name: "Bo"};

const spot = (id: string, participantId: string, y: number) => ({
  h: 0.1,
  id,
  label: id,
  page: 0,
  participantId,
  type: "signature",
  w: 0.3,
  x: 0.1,
  y,
});

// Sends an envelope; when mailDown is set the mail provider throws, so invitations stay queued.
const sendEnvelope = async (
  participants: {email: string; id: string; name: string}[],
  {mailDown}: {mailDown: boolean}
): Promise<Sent> => {
  const fixture = createFixtureSigningPorts();
  // Finalization jobs are captured, never run, so a fully signed envelope stays finalizing.
  fixture.ports.jobs.enqueue = async (): Promise<void> => {};
  if (mailDown) {
    fixture.ports.mail.send = async (): Promise<void> => {
      throw new Error("provider down");
    };
  }
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(new SigningApp({ports: fixture.ports}));
  const app = terreno.build();
  const sender = await authAsUser(app, "admin");
  const started = await sender.post("/signing/start").send({}).expect(200);
  const id = String(unwrap(started).id);
  await fixture.stageUpload(id, FIXTURE_PDF);
  const prepared = await sender.post(`/signing/${id}/prepare`).send({revision: 0}).expect(200);
  await sender
    .post(`/signing/${id}/saveDraft`)
    .send({
      participants,
      revision: unwrap(prepared).revision,
      spots: participants.map((p, i) => spot(`s${i + 1}`, p.id, 0.1 + i * 0.2)),
    })
    .expect(200);
  const draft = await sender.get(`/signing/${id}/draft`).expect(200);
  await sender
    .post(`/signing/${id}/send`)
    .send({revision: unwrap(draft).revision})
    .expect(200);
  return {id, sender};
};

const signAs = async (envelopeId: string, participantId: string, spotId: string): Promise<void> => {
  const reviewed = await review({envelopeId, participantId});
  await sign({
    acceptedDisclosure: true,
    digest: reviewed.digest,
    envelopeId,
    fields: [{id: spotId, mark: {kind: "drawn", png: PNG_1X1}}],
    intent: true,
    participantId,
    previewDigest: reviewed.previewDigest,
    requestId: `req-${participantId}`,
  });
};

const getStatus = async (sent: Sent): Promise<StatusBody> => {
  const res = await sent.sender.get(`/signing/${sent.id}/status`).expect(200);
  return unwrap(res) as unknown as StatusBody;
};

const participantStatus = (status: StatusBody, id: string): StatusParticipant => {
  const found = status.participants.find((p) => p.id === id);
  if (!found) {
    throw new Error(`participant ${id} missing from status`);
  }
  return found;
};

const objectId = (id: string): mongoose.Types.ObjectId => new mongoose.Types.ObjectId(id);

// Writes straight to the collection so the updated-timestamp plugin does not reset `updated`.
const rawSet = async (id: string, set: Record<string, unknown>): Promise<void> => {
  await SigningEnvelope.collection.updateOne({_id: objectId(id)}, {$set: set});
};

const rawOutbox = async (
  id: string
): Promise<{attempts: number; kind: string; participantId: string; status: string}[]> => {
  const raw = (await SigningEnvelope.collection.findOne({_id: objectId(id)})) as unknown as {
    outbox: {attempts: number; kind: string; participantId: string; status: string}[];
  };
  return raw.outbox;
};

const rawEnvelope = async (id: string): Promise<Record<string, unknown>> =>
  (await SigningEnvelope.collection.findOne({_id: objectId(id)})) as unknown as Record<
    string,
    unknown
  >;

const minutesAgo = (minutes: number): Date => DateTime.now().minus({minutes}).toJSDate();
const secondsAgo = (seconds: number): Date => DateTime.now().minus({seconds}).toJSDate();

describe("owner status: failed delivery", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.deleteMany({});
  });

  it("flags an unsigned recipient whose invitation failed and is still pending", async () => {
    const sent = await sendEnvelope([ann, bo], {mailDown: true});
    const outbox = await rawOutbox(sent.id);
    // Precondition: the failed send left pending entries with at least one attempt.
    expect(outbox.some((e) => e.status === "pending" && e.attempts > 0)).toBe(true);

    const status = await getStatus(sent);
    expect(status.status).toBe("sent");
    expect(participantStatus(status, "p1")).toMatchObject({
      deliveryFailed: true,
      id: "p1",
      signed: false,
    });
    expect(participantStatus(status, "p2").deliveryFailed).toBe(true);
  });

  it("does not flag delivered mail", async () => {
    const sent = await sendEnvelope([ann], {mailDown: false});
    const status = await getStatus(sent);
    expect(participantStatus(status, "p1").deliveryFailed).toBe(false);
  });

  it("does not flag pending mail that has never been attempted", async () => {
    const sent = await sendEnvelope([ann], {mailDown: true});
    await SigningEnvelope.collection.updateOne(
      {_id: objectId(sent.id)},
      {$set: {"outbox.$[].attempts": 0}}
    );
    const status = await getStatus(sent);
    expect(participantStatus(status, "p1").deliveryFailed).toBe(false);
  });

  it("flags only the recipient whose own mail failed", async () => {
    const sent = await sendEnvelope([ann, bo], {mailDown: true});
    const outbox = await rawOutbox(sent.id);
    // Bo's mail settled; Ann's is still pending after a failed attempt.
    await rawSet(sent.id, {
      outbox: outbox.map((e) =>
        e.participantId === "p2" ? {...e, status: "delivered"} : {...e, attempts: 2}
      ),
    });
    const status = await getStatus(sent);
    expect(participantStatus(status, "p1").deliveryFailed).toBe(true);
    expect(participantStatus(status, "p2").deliveryFailed).toBe(false);
  });

  it("stops flagging a recipient once they have signed, even with failed mail pending", async () => {
    const sent = await sendEnvelope([ann, bo], {mailDown: true});
    const before = await rawOutbox(sent.id);
    await signAs(sent.id, "p1", "s1");
    // Restore Ann's failed pending entries so only her signed state differs.
    const after = await rawOutbox(sent.id);
    const failedAnn = before
      .filter((e) => e.participantId === "p1")
      .map((e) => ({...e, attempts: Math.max(e.attempts, 1), status: "pending"}));
    await rawSet(sent.id, {
      outbox: [...after.filter((e) => e.participantId !== "p1"), ...failedAnn],
    });

    const status = await getStatus(sent);
    expect(participantStatus(status, "p1")).toMatchObject({
      deliveryFailed: false,
      id: "p1",
      signed: true,
    });
    expect(participantStatus(status, "p2")).toMatchObject({
      deliveryFailed: true,
      id: "p2",
      signed: false,
    });
  });
});

describe("owner status: recipient names", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.deleteMany({});
  });

  it("names each recipient so the sender can tell who is still pending", async () => {
    const sent = await sendEnvelope([ann, bo], {mailDown: false});
    await signAs(sent.id, "p1", "s1");
    const status = await getStatus(sent);
    expect(participantStatus(status, "p1")).toMatchObject({id: "p1", name: "Ann", signed: true});
    expect(participantStatus(status, "p2")).toMatchObject({id: "p2", name: "Bo", signed: false});
  });
});

describe("owner status: worker retry", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.deleteMany({});
  });

  // Every recipient signs and the finalize job never runs, leaving the envelope finalizing.
  // The worker's first step seals the digest; writing that seal stands in for a worker that
  // sealed and then crashed before completing.
  const finalizing = async (): Promise<Sent> => {
    const sent = await sendEnvelope([ann], {mailDown: false});
    await signAs(sent.id, "p1", "s1");
    const raw = await rawEnvelope(sent.id);
    expect(raw.status).toBe("finalizing");
    await rawSet(sent.id, {
      signature: {keyId: "fixture-key", signature: "fixture-seal"},
      updated: DateTime.now().toJSDate(),
    });
    return sent;
  };

  it("reports retrying for a sealed envelope stuck finalizing past the grace period", async () => {
    const sent = await finalizing();
    await rawSet(sent.id, {updated: minutesAgo(5)});
    const status = await getStatus(sent);
    expect(status.status).toBe("finalizing");
    expect(status.retrying).toBe(true);
  });

  it("does not report retrying for a request that just started finalizing", async () => {
    const sent = await finalizing();
    const status = await getStatus(sent);
    expect(status.status).toBe("finalizing");
    expect(status.retrying).toBe(false);
  });

  it("does not report retrying just inside the 60 second grace period", async () => {
    const sent = await finalizing();
    await rawSet(sent.id, {updated: secondsAgo(45)});
    const status = await getStatus(sent);
    expect(status.retrying).toBe(false);
  });

  it("does not report retrying for a stale finalizing envelope with no seal", async () => {
    const sent = await finalizing();
    await SigningEnvelope.collection.updateOne(
      {_id: objectId(sent.id)},
      {$set: {updated: minutesAgo(5)}, $unset: {signature: ""}}
    );
    const status = await getStatus(sent);
    expect(status.retrying).toBe(false);
  });

  it("does not report retrying for a stale sent envelope", async () => {
    const sent = await sendEnvelope([ann], {mailDown: false});
    await rawSet(sent.id, {updated: minutesAgo(5)});
    const status = await getStatus(sent);
    expect(status.status).toBe("sent");
    expect(status.retrying).toBe(false);
  });

  it("does not report retrying for a completed envelope", async () => {
    const sent = await finalizing();
    await rawSet(sent.id, {
      completedAt: minutesAgo(5),
      status: "completed",
      updated: minutesAgo(5),
    });
    const status = await getStatus(sent);
    expect(status.status).toBe("completed");
    expect(status.retrying).toBe(false);
  });
});
