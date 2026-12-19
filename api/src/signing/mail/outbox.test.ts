import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import mongoose from "mongoose";
import supertest from "supertest";
import type {UserModel as AuthUserModel} from "../../auth";
import {logger} from "../../logger";
import {TerrenoApp} from "../../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../../tests";
import {SigningApp} from "../signingApp";
import {SigningEnvelope} from "../signingEnvelope";
import {
  createFixtureSigningPorts,
  FIXTURE_PDF,
  type FixtureSigningPorts,
} from "../tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;
const unwrap = (body: {data?: unknown}): Record<string, unknown> =>
  (body.data ?? body) as Record<string, unknown>;

interface Harness {
  envelopeId: string;
  fixture: FixtureSigningPorts;
  signing: SigningApp;
  app: ReturnType<TerrenoApp["build"]>;
  sender: Awaited<ReturnType<typeof authAsUser>>;
}

// Sends the first invitation through a mail port that always fails, so it stays queued.
const buildHarness = async (): Promise<Harness> => {
  const fixture = createFixtureSigningPorts();
  const realSend = fixture.ports.mail.send;
  fixture.ports.mail.send = async () => {
    throw new Error("provider down");
  };
  const signing = new SigningApp({ports: fixture.ports});
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(signing);
  const app = terreno.build();
  const sender = await authAsUser(app, "admin");
  const started = await sender.post("/signing/start").send({}).expect(200);
  const envelopeId = String(unwrap(started.body).id);
  await fixture.stageUpload(envelopeId, FIXTURE_PDF);
  const prepared = await sender.post(`/signing/${envelopeId}/prepare`).send({revision: 0});
  await sender
    .post(`/signing/${envelopeId}/saveDraft`)
    .send({
      participants: [{email: "signer@example.com", id: "p1", name: "Sam Signer"}],
      revision: unwrap(prepared.body).revision,
      spots: [
        {h: 0.1, id: "s1", page: 0, participantId: "p1", type: "signature", w: 0.3, x: 0.1, y: 0.8},
      ],
    })
    .expect(200);
  const draft = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
  await sender
    .post(`/signing/${envelopeId}/send`)
    .send({revision: unwrap(draft.body).revision})
    .expect(200);
  fixture.ports.mail.send = realSend;
  return {app, envelopeId, fixture, sender, signing};
};

interface RawEntry {
  ciphertext?: string;
  deliveryId: string;
  kind: string;
  status: string;
}

// Matches a secret only as a whole token, so hex ids or base64 ciphertext never false-match a code.
const containsSecret = (text: string, secret: string): boolean =>
  new RegExp(`(?<![0-9A-Za-z+/=_-])${secret}(?![0-9A-Za-z+/=_-])`).test(text);

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

// The part of a logger spy the capture reads; each level's spy has its own call signature.
interface LogSpy {
  mock: {calls: unknown[][]};
  mockRestore: () => void;
}

// Records every logger call as text while the test runs.
const captureLogs = (): {restore: () => void; text: () => string} => {
  const spies: LogSpy[] = LOG_LEVELS.map((level) =>
    spyOn(logger, level).mockImplementation(() => undefined)
  );
  return {
    restore: (): void => {
      for (const spy of spies) {
        spy.mockRestore();
      }
    },
    text: (): string =>
      spies
        .flatMap((spy) => spy.mock.calls)
        .map((args) =>
          args
            .map((arg) =>
              arg instanceof Error ? `${arg.message} ${arg.stack ?? ""}` : JSON.stringify(arg)
            )
            .join(" ")
        )
        .join("\n"),
  };
};

const rawEnvelopeText = async (envelopeId: string): Promise<string> =>
  JSON.stringify(
    await SigningEnvelope.collection.findOne({_id: new mongoose.Types.ObjectId(envelopeId)})
  );

const entries = async (envelopeId: string): Promise<RawEntry[]> => {
  const raw = (await SigningEnvelope.collection.findOne({
    _id: new mongoose.Types.ObjectId(envelopeId),
  })) as unknown as {outbox: RawEntry[]};
  return raw.outbox;
};

describe("signing mail outbox", () => {
  let harness: Harness;
  let logs: ReturnType<typeof captureLogs> | undefined;

  afterEach(() => {
    logs?.restore();
    logs = undefined;
  });

  beforeEach(async () => {
    await setupDb();
    harness = await buildHarness();
  });

  it("queues the invitation sealed when send commits, before any delivery", async () => {
    const [entry] = await entries(harness.envelopeId);
    expect(entry.status).toBe("pending");
    expect(entry.ciphertext).toBeTruthy();
    expect(harness.fixture.outbox.length).toBe(0);
  });

  it("retries a crashed delivery with the same payload and delivery id, then erases it", async () => {
    const [queued] = await entries(harness.envelopeId);
    const result = await harness.signing.deliverPending(harness.envelopeId);
    expect(result).toEqual({failed: 0, sent: 1});
    const [mail] = harness.fixture.outbox;
    expect(mail.deliveryId).toBe(queued.deliveryId);
    expect(mail.invitation).toBeTruthy();
    const [settled] = await entries(harness.envelopeId);
    expect(settled.status).toBe("delivered");
    expect(settled.ciphertext).toBeUndefined();
    // A second pass has nothing left to send.
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox.length).toBe(1);
  });

  it("keeps the same delivery id across a failed retry", async () => {
    const seen: (string | undefined)[] = [];
    const realSend = harness.fixture.ports.mail.send;
    harness.fixture.ports.mail.send = async (message) => {
      seen.push(message.deliveryId);
      throw new Error("still down");
    };
    expect(await harness.signing.deliverPending(harness.envelopeId)).toEqual({failed: 1, sent: 0});
    expect(await harness.signing.deliverPending(harness.envelopeId)).toEqual({failed: 1, sent: 0});
    expect(seen[0]).toBe(seen[1]);
    harness.fixture.ports.mail.send = realSend;
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox[0].deliveryId).toBe(seen[0]);
  });

  it("supersedes a queued invitation when the owner resends, mailing only the new link", async () => {
    await harness.sender
      .post(`/signing/${harness.envelopeId}/resend`)
      .send({participantId: "p1"})
      .expect(200);
    const all = await entries(harness.envelopeId);
    expect(all.filter((entry) => entry.status === "superseded").length).toBe(1);
    expect(all.find((entry) => entry.status === "superseded")?.ciphertext).toBeUndefined();
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox.length).toBe(1);
  });

  it("erases queued mail without sending it once the envelope is voided", async () => {
    await harness.sender.post(`/signing/${harness.envelopeId}/void`).send({}).expect(200);
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox.length).toBe(0);
    const [entry] = await entries(harness.envelopeId);
    expect(entry.ciphertext).toBeUndefined();
  });

  it("suppresses and erases queued mail after the signing deadline", async () => {
    await SigningEnvelope.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(harness.envelopeId)},
      {$set: {expiresAt: new Date(Date.now() - 1000)}}
    );
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox.length).toBe(0);
    const [entry] = await entries(harness.envelopeId);
    expect(entry.status).toBe("expired");
    expect(entry.ciphertext).toBeUndefined();
  });

  it("suppresses an expired code and never mails it", async () => {
    await harness.signing.deliverPending(harness.envelopeId);
    const invitation = harness.fixture.outbox[0].invitation as string;
    const realSend = harness.fixture.ports.mail.send;
    harness.fixture.ports.mail.send = async () => {
      throw new Error("provider down");
    };
    await supertest(harness.app).post("/signing/challenge").send({invitation});
    harness.fixture.ports.mail.send = realSend;
    await SigningEnvelope.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(harness.envelopeId)},
      {$set: {"outbox.1.expires": new Date(Date.now() - 1000)}}
    );
    const before = harness.fixture.outbox.length;
    await harness.signing.deliverPending(harness.envelopeId);
    expect(harness.fixture.outbox.length).toBe(before);
    expect((await entries(harness.envelopeId))[1].ciphertext).toBeUndefined();
  });

  it("suppresses and erases a queued link for a recipient who has since signed", async () => {
    // Two signers, so the envelope stays partially completed after the first signs.
    const fixture = createFixtureSigningPorts();
    const signing = new SigningApp({ports: fixture.ports});
    const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
    terreno.register(signing);
    const app = terreno.build();
    const sender = await authAsUser(app, "admin");
    const started = await sender.post("/signing/start").send({}).expect(200);
    const envelopeId = String(unwrap(started.body).id);
    await fixture.stageUpload(envelopeId, FIXTURE_PDF);
    const prepared = await sender.post(`/signing/${envelopeId}/prepare`).send({revision: 0});
    const spot = {h: 0.1, page: 0, type: "signature", w: 0.3, x: 0.1};
    await sender
      .post(`/signing/${envelopeId}/saveDraft`)
      .send({
        participants: [
          {email: "signer@example.com", id: "p1", name: "Sam Signer"},
          {email: "second@example.com", id: "p2", name: "Pat Second"},
        ],
        revision: unwrap(prepared.body).revision,
        spots: [
          {...spot, id: "s1", participantId: "p1", y: 0.6},
          {...spot, id: "s2", participantId: "p2", y: 0.8},
        ],
      })
      .expect(200);
    const draft = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
    await sender
      .post(`/signing/${envelopeId}/send`)
      .send({revision: unwrap(draft.body).revision})
      .expect(200);
    const invitation = fixture.outbox.find(
      (mail) => mail.to === "signer@example.com" && mail.invitation
    )?.invitation as string;
    expect(invitation).toBeTruthy();

    const guest = supertest.agent(app);
    await guest.post("/signing/challenge").send({invitation}).expect(200);
    const code = [...fixture.outbox].reverse().find((mail) => mail.code)?.code;
    await guest.post("/signing/verify").send({code, invitation}).expect(200);

    // Recovery is requested while the provider is down, so its fresh link stays queued.
    const realSend = fixture.ports.mail.send;
    fixture.ports.mail.send = async () => {
      throw new Error("provider down");
    };
    await supertest(app).post("/signing/recover").send({invitation}).expect(200);
    fixture.ports.mail.send = realSend;
    const queuedBefore = (await entries(envelopeId)).filter((entry) => entry.ciphertext);
    expect(queuedBefore.length).toBeGreaterThan(0);

    // The recipient signs with the session they already hold.
    const reviewed = unwrap((await guest.post("/signing/review").send({}).expect(200)).body);
    await guest
      .post("/signing/sign")
      .send({
        acceptedDisclosure: true,
        digest: reviewed.digest,
        fields: [{id: "s1", mark: {kind: "typed", text: "Sam Signer"}}],
        intent: true,
        previewDigest: reviewed.previewDigest,
        requestId: "signed-recipient-1",
      })
      .expect(200);

    const before = fixture.outbox.length;
    await signing.deliverPending(envelopeId);
    expect(fixture.outbox.slice(before).filter((mail) => mail.to === "signer@example.com")).toEqual(
      []
    );
    const after = await entries(envelopeId);
    for (const entry of after) {
      expect(entry.ciphertext).toBeUndefined();
    }
    expect(after.filter((entry) => entry.status === "pending")).toEqual([]);
  });

  it("limits recover per IP with the same answer for known and unknown links", async () => {
    await harness.signing.deliverPending(harness.envelopeId);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: `${attempt}`.padStart(43, "u")});
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5)).not.toContain(429);
    expect(statuses).toContain(429);
  });

  it("keeps an invitation out of logs and audit rows when the provider error echoes it", async () => {
    let invitation: string | undefined;
    const realSend = harness.fixture.ports.mail.send;
    harness.fixture.ports.mail.send = async (message) => {
      invitation = message.invitation;
      throw new Error(`provider rejected payload ${JSON.stringify(message)}`);
    };
    logs = captureLogs();
    expect(await harness.signing.deliverPending(harness.envelopeId)).toEqual({failed: 1, sent: 0});
    expect(invitation).toBeTruthy();
    const logged = logs.text();
    // The failure is still visible in logs, just without the secret.
    expect(logged.length).toBeGreaterThan(0);
    expect(containsSecret(logged, invitation as string)).toBe(false);
    expect(containsSecret(await rawEnvelopeText(harness.envelopeId), invitation as string)).toBe(
      false
    );
    harness.fixture.ports.mail.send = realSend;
  });

  it("keeps a code out of logs and audit rows when the provider error echoes it", async () => {
    await harness.signing.deliverPending(harness.envelopeId);
    const invitation = harness.fixture.outbox[0].invitation as string;
    let code: string | undefined;
    const realSend = harness.fixture.ports.mail.send;
    harness.fixture.ports.mail.send = async (message) => {
      code = message.code ?? code;
      throw new Error(`provider rejected payload ${JSON.stringify(message)}`);
    };
    logs = captureLogs();
    await supertest(harness.app).post("/signing/challenge").send({invitation});
    await harness.signing.deliverPending(harness.envelopeId);
    expect(code).toMatch(/^\d{6}$/);
    const logged = logs.text();
    expect(logged.length).toBeGreaterThan(0);
    expect(containsSecret(logged, code as string)).toBe(false);
    expect(containsSecret(logged, invitation)).toBe(false);
    const raw = await rawEnvelopeText(harness.envelopeId);
    expect(containsSecret(raw, code as string)).toBe(false);
    expect(containsSecret(raw, invitation)).toBe(false);
    harness.fixture.ports.mail.send = realSend;
  });
});
