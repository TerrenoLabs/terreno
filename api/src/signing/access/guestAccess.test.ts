import {afterEach, beforeEach, describe, expect, it, setSystemTime} from "bun:test";
import {createHash, createHmac} from "node:crypto";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../../auth";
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

interface Harness {
  app: express.Application;
  envelopeId: string;
  fixture: FixtureSigningPorts;
  invitation: string;
  sender: Awaited<ReturnType<typeof authAsUser>>;
}

const unwrap = (body: {data?: unknown}): Record<string, unknown> =>
  (body.data ?? body) as Record<string, unknown>;

const latestMail = (fixture: FixtureSigningPorts, key: "code" | "invitation"): string | undefined =>
  [...fixture.outbox].reverse().find((mail) => mail[key])?.[key];

const buildHarness = async (): Promise<Harness> => {
  const fixture = createFixtureSigningPorts();
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(new SigningApp({ports: fixture.ports}));
  const app = terreno.build();
  const sender = await authAsUser(app, "admin");

  const started = await sender.post("/signing/start").send({}).expect(200);
  const envelopeId = String(unwrap(started.body).id);
  await fixture.stageUpload(envelopeId, FIXTURE_PDF);
  const prepared = await sender.post(`/signing/${envelopeId}/prepare`).send({revision: 0});
  const revision = unwrap(prepared.body).revision;
  await sender
    .post(`/signing/${envelopeId}/saveDraft`)
    .send({
      participants: [{email: "signer@example.com", id: "p1", name: "Sam Signer"}],
      revision,
      spots: [
        {
          h: 0.1,
          id: "s1",
          label: "Sig",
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
  const draft = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
  await sender
    .post(`/signing/${envelopeId}/send`)
    .send({revision: unwrap(draft.body).revision})
    .expect(200);
  const invitation = latestMail(fixture, "invitation");
  if (!invitation) {
    throw new Error("send did not mail an invitation");
  }
  return {app, envelopeId, fixture, invitation, sender};
};

const verifiedAgent = async (harness: Harness): Promise<ReturnType<typeof supertest.agent>> => {
  const guest = supertest.agent(harness.app);
  await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
  await guest
    .post("/signing/verify")
    .send({code: latestMail(harness.fixture, "code"), invitation: harness.invitation})
    .expect(200);
  return guest;
};

const pkcePair = (): {challenge: string; verifier: string} => {
  const verifier = "v".repeat(43);
  return {
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    verifier,
  };
};

const bearerFrom = (body: {data?: unknown}): string => {
  const data = unwrap(body);
  return String(data.bearer ?? data.token ?? data.accessToken ?? "");
};

const allStrings = (value: unknown, found: string[] = []): string[] => {
  if (typeof value === "string") {
    found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      allStrings(item, found);
    }
  } else if (value && typeof value === "object" && !(value instanceof Date)) {
    for (const item of Object.values(value as Record<string, unknown>)) {
      allStrings(item, found);
    }
  }
  return found;
};

const rawEnvelope = async (envelopeId: string): Promise<unknown> =>
  SigningEnvelope.collection.findOne({_id: new mongoose.Types.ObjectId(envelopeId)});

/** Every document in every collection, serialized, so a leaked secret is found wherever it landed. */
const dumpDatabase = async (): Promise<string> => {
  const db = mongoose.connection.db;
  if (!db) {
    throw new Error("no database");
  }
  const parts: string[] = [];
  for (const {name} of await db.listCollections().toArray()) {
    if (name.startsWith("system.")) {
      continue;
    }
    parts.push(JSON.stringify(await db.collection(name).find({}).toArray()));
  }
  return parts.join("\n");
};

const describeRecipientAuthExtras = (getHarness: () => Harness): void => {
  describe("hardening", () => {
    it("keys the code digest with a secret that is not stored beside it", async () => {
      const harness = getHarness();
      await supertest
        .agent(harness.app)
        .post("/signing/challenge")
        .send({invitation: harness.invitation})
        .expect(200);
      const code = latestMail(harness.fixture, "code") as string;
      const strings = allStrings(await rawEnvelope(harness.envelopeId));
      const stored = new Set(strings);
      const candidates = (key: string): string[] => [
        createHmac("sha256", key).update(code).digest("hex"),
        createHash("sha256").update(`${key}${code}`).digest("hex"),
        createHash("sha256").update(`${code}${key}`).digest("hex"),
      ];
      // A reader of the stored document must not be able to recompute the stored digest.
      const plain = createHash("sha256").update(code).digest("hex");
      expect(stored.has(plain)).toBe(false);
      const leaked = strings.filter((key) => candidates(key).some((digest) => stored.has(digest)));
      expect(leaked).toEqual([]);
    });

    it("rate limits challenges by IP across different recipients", async () => {
      const harness = getHarness();
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 40; attempt++) {
        const res = await supertest(harness.app)
          .post("/signing/challenge")
          .send({
            invitation: Buffer.from(`unknown-${attempt}-${"x".repeat(40)}`).toString("base64url"),
          });
        statuses.push(res.status);
      }
      expect(statuses).toContain(429);
      expect(statuses.slice(0, 5)).not.toContain(429);
    });

    it("leaves no plaintext invitation or code anywhere in the database after delivery", async () => {
      const harness = getHarness();
      await supertest
        .agent(harness.app)
        .post("/signing/challenge")
        .send({invitation: harness.invitation})
        .expect(200);
      const code = latestMail(harness.fixture, "code") as string;
      const dump = await dumpDatabase();
      expect(dump).not.toContain(harness.invitation);
      expect(dump).not.toContain(`"${code}"`);
    });

    it("keeps a code out of the database in plaintext while its delivery is failing", async () => {
      const harness = getHarness();
      let attempted: {code?: string} | undefined;
      harness.fixture.ports.mail.send = async (message) => {
        if (message.code) {
          attempted = message;
          throw new Error("provider down");
        }
      };
      const res = await supertest(harness.app)
        .post("/signing/challenge")
        .send({invitation: harness.invitation});
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(attempted?.code).toMatch(/^\d{6}$/);
      const dump = await dumpDatabase();
      expect(dump).not.toContain(`"${attempted?.code}"`);
      expect(dump).not.toContain(harness.invitation);
    });

    it("gives every mail a delivery id that is stable for an identical payload", async () => {
      const harness = getHarness();
      const attempts: Record<string, unknown>[] = [];
      const realSend = harness.fixture.ports.mail.send;
      let shouldFail = true;
      harness.fixture.ports.mail.send = async (message) => {
        attempts.push(message as unknown as Record<string, unknown>);
        if (shouldFail && message.code) {
          throw new Error("provider down");
        }
        await realSend(message);
      };
      const guest = supertest.agent(harness.app);
      await guest.post("/signing/challenge").send({invitation: harness.invitation});
      shouldFail = false;
      await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
      const idOf = (mail: Record<string, unknown>): unknown =>
        mail.deliveryId ?? mail.idempotencyKey;
      const codeMails = attempts.filter((mail) => mail.code);
      expect(codeMails.length).toBeGreaterThanOrEqual(2);
      for (const mail of codeMails) {
        expect(typeof idOf(mail)).toBe("string");
      }
      for (const first of codeMails) {
        for (const second of codeMails) {
          // Identical payload means the provider must see the identical idempotency key.
          const samePayload = first.code === second.code && first.to === second.to;
          expect(idOf(first) === idOf(second)).toBe(samePayload);
        }
      }
    });
  });
};

interface TwoSignerHarness {
  app: express.Application;
  envelopeId: string;
  fixture: FixtureSigningPorts;
  invitations: {p1: string; p2: string};
  sender: Awaited<ReturnType<typeof authAsUser>>;
  signing: SigningApp;
}

/** An envelope with two signers, so one can sign while the envelope stays partially completed. */
const buildTwoSignerHarness = async (): Promise<TwoSignerHarness> => {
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
  const spot = {h: 0.1, label: "Sig", page: 0, type: "signature", w: 0.3, x: 0.1};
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
  const invitationFor = (to: string): string => {
    const found = [...fixture.outbox].reverse().find((mail) => mail.to === to && mail.invitation);
    if (!found?.invitation) {
      throw new Error(`send did not mail an invitation to ${to}`);
    }
    return found.invitation;
  };
  return {
    app,
    envelopeId,
    fixture,
    invitations: {p1: invitationFor("signer@example.com"), p2: invitationFor("second@example.com")},
    sender,
    signing,
  };
};

/** Reviews and signs the verified recipient's one spot through the guest routes. */
const signAs = async (guest: ReturnType<typeof supertest.agent>): Promise<void> => {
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
};

/** How many mail messages the envelope's outbox has ever queued. */
const queuedMailCount = async (envelopeId: string): Promise<number> => {
  const raw = (await rawEnvelope(envelopeId)) as {outbox?: unknown[]} | null;
  return raw?.outbox?.length ?? 0;
};

describe("SigningApp recipient authentication", () => {
  let harness: Harness;

  beforeEach(async () => {
    await setupDb();
    harness = await buildHarness();
  });

  afterEach(() => {
    setSystemTime();
  });

  it("issues a random 256-bit invitation and stores only its digest", async () => {
    expect(Buffer.from(harness.invitation, "base64url").length).toBeGreaterThanOrEqual(32);
    const second = await buildHarness();
    expect(second.invitation).not.toBe(harness.invitation);

    await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation})
      .expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    const stored = JSON.stringify(await SigningEnvelope.findById(harness.envelopeId));
    expect(stored).not.toContain(harness.invitation);
    expect(stored).not.toContain(`"${code}"`);
  });

  it("does not send a code on a GET of the invitation link", async () => {
    const before = harness.fixture.outbox.length;
    const res = await supertest
      .agent(harness.app)
      .get(`/signing/challenge?invitation=${harness.invitation}`);
    expect([401, 404, 405]).toContain(res.status);
    expect(harness.fixture.outbox.length).toBe(before);
  });

  it("sends a six-digit code only on an explicit POST challenge", async () => {
    await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation})
      .expect(200);
    expect(latestMail(harness.fixture, "code")).toMatch(/^\d{6}$/);
  });

  it("locks the code after five wrong attempts even if the right code follows", async () => {
    const guest = supertest.agent(harness.app);
    await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt++) {
      await guest
        .post("/signing/verify")
        .send({code: wrong, invitation: harness.invitation})
        .expect(401);
    }
    await guest.post("/signing/verify").send({code, invitation: harness.invitation}).expect(401);
  });

  it("counts parallel wrong guesses so the right code is locked out after them", async () => {
    await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation})
      .expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    const wrong = code === "000000" ? "111111" : "000000";
    const responses = await Promise.all(
      Array.from({length: 20}, () =>
        supertest(harness.app)
          .post("/signing/verify")
          .send({code: wrong, invitation: harness.invitation})
      )
    );
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status >= 500)).toEqual([]);
    expect(statuses.every((status) => status === 401 || status === 429)).toBe(true);
    const after = await supertest(harness.app)
      .post("/signing/verify")
      .send({code, invitation: harness.invitation});
    expect(after.status).not.toBe(200);
    expect(after.headers["set-cookie"]).toBeUndefined();
  });

  it("evaluates at most five parallel guesses when the right code is among them", async () => {
    await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation})
      .expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    const wrong = code === "000000" ? "111111" : "000000";
    const guesses = [...Array.from({length: 12}, () => wrong), code];
    const responses = await Promise.all(
      guesses.map((guess) =>
        supertest(harness.app)
          .post("/signing/verify")
          .send({code: guess, invitation: harness.invitation})
      )
    );
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status >= 500)).toEqual([]);
    // Every guess beyond the fifth is refused without being compared.
    expect(
      statuses.filter((status) => status === 401 || status === 429).length
    ).toBeGreaterThanOrEqual(guesses.length - 5);
  });

  it("rejects a code ten minutes and one second after it was sent", async () => {
    const guest = supertest.agent(harness.app);
    await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    setSystemTime(new Date(Date.now() + 10 * 60 * 1000 + 1000));
    await guest.post("/signing/verify").send({code, invitation: harness.invitation}).expect(401);
  });

  it("rejects a replayed code after it has been redeemed", async () => {
    await verifiedAgent(harness);
    const code = latestMail(harness.fixture, "code") as string;
    await supertest
      .agent(harness.app)
      .post("/signing/verify")
      .send({code, invitation: harness.invitation})
      .expect(401);
  });

  it("sets a 15-minute HttpOnly SameSite session cookie", async () => {
    const guest = supertest.agent(harness.app);
    await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
    const res = await guest
      .post("/signing/verify")
      .send({code: latestMail(harness.fixture, "code"), invitation: harness.invitation})
      .expect(200);
    const cookie = (res.headers["set-cookie"] as unknown as string[]).join(";");
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=(Strict|Lax)/i);
    expect(cookie).toMatch(/Max-Age=900/i);
    expect(cookie).toMatch(/Path=\/signing/i);
  });

  it("marks the session cookie Secure on a non-production HTTPS deployment", async () => {
    const previous = process.env.NODE_ENV;
    try {
      // Staging and preview hosts serve HTTPS too, so Secure must not hinge on NODE_ENV=production.
      (process.env as Record<string, string | undefined>).NODE_ENV = "staging";
      const staging = await buildHarness();
      const guest = supertest.agent(staging.app);
      await guest.post("/signing/challenge").send({invitation: staging.invitation}).expect(200);
      const res = await guest
        .post("/signing/verify")
        .send({code: latestMail(staging.fixture, "code"), invitation: staging.invitation})
        .expect(200);
      const cookie = (res.headers["set-cookie"] as unknown as string[]).join(";");
      expect(cookie).toMatch(/;\s*Secure(;|$)/i);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/Path=\/signing/i);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("redeems one code exactly once when correct verifies race", async () => {
    await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation})
      .expect(200);
    const code = latestMail(harness.fixture, "code") as string;
    const responses = await Promise.all(
      Array.from({length: 5}, () =>
        supertest(harness.app).post("/signing/verify").send({code, invitation: harness.invitation})
      )
    );
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 200).length).toBe(1);
    expect(statuses.filter((status) => status !== 200).every((status) => status === 401)).toBe(
      true
    );
  });

  it("refuses a new challenge or verify on an invitation that was already redeemed", async () => {
    await verifiedAgent(harness);
    const redeemedCode = latestMail(harness.fixture, "code") as string;
    const before = harness.fixture.outbox.length;

    const challenge = await supertest
      .agent(harness.app)
      .post("/signing/challenge")
      .send({invitation: harness.invitation});
    expect([401, 404]).toContain(challenge.status);
    expect(harness.fixture.outbox.length).toBe(before);

    const verify = await supertest(harness.app)
      .post("/signing/verify")
      .send({code: redeemedCode, invitation: harness.invitation});
    expect(verify.status).toBe(401);
    expect(verify.headers["set-cookie"]).toBeUndefined();

    const {challenge: pkce} = pkcePair();
    const nativeChallenge = await supertest(harness.app)
      .post("/signing/challenge")
      .send({codeChallenge: pkce, invitation: harness.invitation});
    expect([401, 404]).toContain(nativeChallenge.status);
    expect(harness.fixture.outbox.length).toBe(before);

    // The consumed link still works as a recover lookup.
    await supertest(harness.app)
      .post("/signing/recover")
      .send({invitation: harness.invitation})
      .expect(200);
    const sent = harness.fixture.outbox.slice(before);
    expect(sent.length).toBe(1);
    expect(sent[0].to).toBe("signer@example.com");
    expect(sent[0].invitation).toBeDefined();
    expect(sent[0].invitation).not.toBe(harness.invitation);
  });

  it("rejects a cookie-authenticated write from a foreign origin", async () => {
    const guest = await verifiedAgent(harness);
    const res = await guest.post("/signing/review").set("Origin", "https://evil.example").send({});
    expect(res.status).toBe(403);
  });

  it("expires the session after 15 minutes", async () => {
    const guest = await verifiedAgent(harness);
    await guest.post("/signing/review").send({}).expect(200);
    setSystemTime(new Date(Date.now() + 15 * 60 * 1000 + 1000));
    const res = await guest.post("/signing/review").send({});
    expect([401, 404]).toContain(res.status);
  });

  it("rate limits challenges for one recipient with 429", async () => {
    const guest = supertest.agent(harness.app);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      const res = await guest.post("/signing/challenge").send({invitation: harness.invitation});
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });

  it("shows a provider failure and succeeds on retry", async () => {
    let shouldFail = true;
    const realSend = harness.fixture.ports.mail.send;
    harness.fixture.ports.mail.send = async (message) => {
      if (shouldFail && message.code) {
        throw new Error("provider down");
      }
      await realSend(message);
    };
    const guest = supertest.agent(harness.app);
    const failed = await guest.post("/signing/challenge").send({invitation: harness.invitation});
    expect(failed.status).toBeGreaterThanOrEqual(500);
    shouldFail = false;
    await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
  });

  describeRecipientAuthExtras(() => harness);

  describe("owner resend", () => {
    it("rotates the invitation and revokes the old link and sessions", async () => {
      const guest = await verifiedAgent(harness);
      await harness.sender
        .post(`/signing/${harness.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const fresh = latestMail(harness.fixture, "invitation") as string;
      expect(fresh).not.toBe(harness.invitation);

      const oldLink = await supertest
        .agent(harness.app)
        .post("/signing/challenge")
        .send({invitation: harness.invitation});
      expect([401, 404]).toContain(oldLink.status);
      const oldSession = await guest.post("/signing/review").send({});
      expect([401, 404]).toContain(oldSession.status);

      await supertest
        .agent(harness.app)
        .post("/signing/challenge")
        .send({invitation: fresh})
        .expect(200);
    });

    it("refuses a resend from a different sender", async () => {
      await harness.sender
        .post(`/signing/${harness.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const other = await authAsUser(harness.app, "notAdmin");
      const res = await other
        .post(`/signing/${harness.envelopeId}/resend`)
        .send({participantId: "p1"});
      expect([403, 404]).toContain(res.status);
    });
  });

  describe("native PKCE exchange", () => {
    it("redeems only with the matching verifier and returns a scoped bearer", async () => {
      const {challenge, verifier} = pkcePair();
      const device = supertest.agent(harness.app);
      await device
        .post("/signing/challenge")
        .send({codeChallenge: challenge, invitation: harness.invitation})
        .expect(200);
      const code = latestMail(harness.fixture, "code") as string;

      await device
        .post("/signing/verify")
        .send({code, codeVerifier: "w".repeat(43), invitation: harness.invitation})
        .expect(401);
      await device.post("/signing/verify").send({code, invitation: harness.invitation}).expect(401);

      const redeemed = await device
        .post("/signing/verify")
        .send({code, codeVerifier: verifier, invitation: harness.invitation})
        .expect(200);
      const bearer = bearerFrom(redeemed.body);
      expect(bearer.length).toBeGreaterThan(20);
      expect(unwrap(redeemed.body).envelopeId).toBe(harness.envelopeId);

      const review = await supertest(harness.app)
        .post("/signing/review")
        .set("Authorization", `Bearer ${bearer}`)
        .send({})
        .expect(200);
      expect(unwrap(review.body).digest).toBeDefined();
    });

    it("expires the native bearer after 15 minutes", async () => {
      const {challenge, verifier} = pkcePair();
      const device = supertest.agent(harness.app);
      await device
        .post("/signing/challenge")
        .send({codeChallenge: challenge, invitation: harness.invitation})
        .expect(200);
      const redeemed = await device
        .post("/signing/verify")
        .send({
          code: latestMail(harness.fixture, "code"),
          codeVerifier: verifier,
          invitation: harness.invitation,
        })
        .expect(200);
      const bearer = bearerFrom(redeemed.body);
      const issuedAt = Date.now();

      setSystemTime(new Date(issuedAt + 14 * 60 * 1000));
      await supertest(harness.app)
        .post("/signing/review")
        .set("Authorization", `Bearer ${bearer}`)
        .send({})
        .expect(200);

      setSystemTime(new Date(issuedAt + 15 * 60 * 1000 + 1000));
      const expired = await supertest(harness.app)
        .post("/signing/review")
        .set("Authorization", `Bearer ${bearer}`)
        .send({});
      expect(expired.status).toBe(401);
    });

    it("rejects a bearer once the invitation is rotated by the owner", async () => {
      const {challenge, verifier} = pkcePair();
      const device = supertest.agent(harness.app);
      await device
        .post("/signing/challenge")
        .send({codeChallenge: challenge, invitation: harness.invitation})
        .expect(200);
      const redeemed = await device
        .post("/signing/verify")
        .send({
          code: latestMail(harness.fixture, "code"),
          codeVerifier: verifier,
          invitation: harness.invitation,
        })
        .expect(200);
      const bearer = bearerFrom(redeemed.body);
      await harness.sender
        .post(`/signing/${harness.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const res = await supertest(harness.app)
        .post("/signing/review")
        .set("Authorization", `Bearer ${bearer}`)
        .send({});
      expect([401, 404]).toContain(res.status);
    });
  });

  describe("forwarded invitation alone", () => {
    /** A well-formed sign body, so a 401 comes from the missing credential and not validation. */
    const signPayload = {
      acceptedDisclosure: true,
      digest: "a".repeat(64),
      fields: [{id: "s1", mark: {kind: "typed", text: "Sam Signer"}}],
      intent: true,
      previewDigest: "b".repeat(64),
      requestId: "forwarded-1",
    };
    const routes: Array<{body: Record<string, unknown>; route: string}> = [
      {body: {}, route: "/signing/review"},
      {body: signPayload, route: "/signing/sign"},
    ];

    it("grants no access with no credential at all", async () => {
      for (const {body, route} of routes) {
        const res = await supertest(harness.app).post(route).send(body);
        expect({route, status: res.status}).toEqual({route, status: 401});
      }
    });

    it("grants no access when the invitation is presented as a bearer", async () => {
      for (const {body, route} of routes) {
        const res = await supertest(harness.app)
          .post(route)
          .set("Authorization", `Bearer ${harness.invitation}`)
          .send(body);
        expect({route, status: res.status}).toEqual({route, status: 401});
      }
    });

    it("grants no access when the invitation is presented as the session cookie", async () => {
      const probe = supertest.agent(harness.app);
      await probe.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
      const verified = await probe
        .post("/signing/verify")
        .send({code: latestMail(harness.fixture, "code"), invitation: harness.invitation})
        .expect(200);
      const setCookie = verified.headers["set-cookie"] as unknown as string[] | string | undefined;
      const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      const cookieName = first?.split("=")[0];
      expect(cookieName).toBeTruthy();

      const holder = await buildHarness();
      for (const {body, route} of routes) {
        const res = await supertest(holder.app)
          .post(route)
          .set("Cookie", `${cookieName}=${holder.invitation}`)
          .send(body);
        expect({route, status: res.status}).toEqual({route, status: 401});
      }
    });

    it("grants no access when the invitation is sent in the body", async () => {
      const review = await supertest(harness.app)
        .post("/signing/review")
        .send({envelopeId: harness.envelopeId, invitation: harness.invitation});
      expect(review.status).toBe(401);
      // sign rejects unknown body keys, so a 400 there would also deny; either way, never 2xx.
      const sign = await supertest(harness.app)
        .post("/signing/sign")
        .send({...signPayload, invitation: harness.invitation});
      expect([400, 401]).toContain(sign.status);
    });
  });

  describe("recover", () => {
    it("answers identically for a known and an unknown invitation", async () => {
      const known = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation});
      const unknown = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: "x".repeat(43)});
      expect(known.status).toBe(200);
      expect(known.status).toBe(unknown.status);
      // The envelope carries a per-request id, so compare the payload only.
      expect(unwrap(known.body)).toEqual(unwrap(unknown.body));
    });

    it("mails a fresh link only to the frozen mailbox and revokes old credentials on redemption", async () => {
      const guest = await verifiedAgent(harness);
      const before = harness.fixture.outbox.length;
      await supertest(harness.app)
        .post("/signing/recover")
        .send({email: "attacker@example.com", invitation: harness.invitation})
        .expect(200);
      const sent = harness.fixture.outbox.slice(before);
      expect(sent.length).toBe(1);
      expect(sent[0].to).toBe("signer@example.com");
      const fresh = sent[0].invitation as string;
      expect(fresh).toBeDefined();
      expect(fresh).not.toBe(harness.invitation);

      // Requesting recovery alone does not cut off the working session.
      await guest.post("/signing/review").send({}).expect(200);

      const next = supertest.agent(harness.app);
      await next.post("/signing/challenge").send({invitation: fresh}).expect(200);
      await next
        .post("/signing/verify")
        .send({code: latestMail(harness.fixture, "code"), invitation: fresh})
        .expect(200);
      const stale = await guest.post("/signing/review").send({});
      expect([401, 404]).toContain(stale.status);
      await next.post("/signing/review").send({}).expect(200);
    });

    it("refuses on a fresh recovery link a code that was issued before that recovery", async () => {
      await verifiedAgent(harness);
      await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation})
        .expect(200);
      const first = latestMail(harness.fixture, "invitation") as string;
      expect(first).not.toBe(harness.invitation);
      await supertest(harness.app).post("/signing/challenge").send({invitation: first}).expect(200);
      const earlier = latestMail(harness.fixture, "code") as string;
      expect(earlier).toMatch(/^\d{6}$/);

      await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation})
        .expect(200);
      const fresh = latestMail(harness.fixture, "invitation") as string;
      expect(fresh).not.toBe(first);

      const stale = await supertest(harness.app)
        .post("/signing/verify")
        .send({code: earlier, invitation: fresh});
      expect(stale.status).toBe(401);
      expect(stale.headers["set-cookie"]).toBeUndefined();

      // A code requested through the fresh link redeems it.
      const next = supertest.agent(harness.app);
      await next.post("/signing/challenge").send({invitation: fresh}).expect(200);
      const current = latestMail(harness.fixture, "code") as string;
      await next.post("/signing/verify").send({code: current, invitation: fresh}).expect(200);
    });

    it("refuses on a fresh recovery link the code challenged on the original link", async () => {
      const guest = supertest.agent(harness.app);
      await guest.post("/signing/challenge").send({invitation: harness.invitation}).expect(200);
      const earlier = latestMail(harness.fixture, "code") as string;
      const before = harness.fixture.outbox.length;
      await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation})
        .expect(200);
      const fresh = harness.fixture.outbox
        .slice(before)
        .find((mail) => mail.invitation)?.invitation;
      if (!fresh) {
        // Recovery from an unredeemed link may send nothing; then no fresh link can be misused.
        return;
      }
      const res = await supertest(harness.app)
        .post("/signing/verify")
        .send({code: earlier, invitation: fresh});
      expect(res.status).toBe(401);
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("floods of known and unknown links look identical and the known one stops mailing", async () => {
      const knownBefore = harness.fixture.outbox.length;
      const known: number[] = [];
      for (let attempt = 0; attempt < 12; attempt++) {
        const res = await supertest(harness.app)
          .post("/signing/recover")
          .send({invitation: harness.invitation});
        known.push(res.status);
      }
      expect(harness.fixture.outbox.length - knownBefore).toBeLessThanOrEqual(5);

      const other = await buildHarness();
      const unknown: number[] = [];
      for (let attempt = 0; attempt < 12; attempt++) {
        const res = await supertest(other.app)
          .post("/signing/recover")
          .send({invitation: "y".repeat(43)});
        unknown.push(res.status);
      }
      expect(known).toEqual(unknown);
    });

    it("does not share its throttle bucket with challenge", async () => {
      for (let attempt = 0; attempt < 12; attempt++) {
        await supertest(harness.app)
          .post("/signing/challenge")
          .send({invitation: harness.invitation});
      }
      const before = harness.fixture.outbox.length;
      await supertest(harness.app).post("/signing/recover").send({invitation: harness.invitation});
      const sent = harness.fixture.outbox.slice(before);
      expect(sent.filter((mail) => mail.invitation).length).toBe(1);
    });

    it("sends nothing after the signing deadline and answers the same", async () => {
      await SigningEnvelope.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(harness.envelopeId)},
        {$set: {expiresAt: new Date(Date.now() - 60 * 1000)}}
      );
      const before = harness.fixture.outbox.length;
      const res = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation});
      const unknown = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: "z".repeat(43)});
      expect(res.status).toBe(200);
      expect(unwrap(res.body)).toEqual(unwrap(unknown.body));
      expect(harness.fixture.outbox.length).toBe(before);
    });

    it("sends nothing to a recipient who already signed a partially completed envelope", async () => {
      const two = await buildTwoSignerHarness();
      const invitation = two.invitations.p1;
      const guest = supertest.agent(two.app);
      await guest.post("/signing/challenge").send({invitation}).expect(200);
      await guest
        .post("/signing/verify")
        .send({code: latestMail(two.fixture, "code"), invitation})
        .expect(200);
      await signAs(guest);

      const before = two.fixture.outbox.length;
      const queuedBefore = await queuedMailCount(two.envelopeId);
      const res = await supertest(two.app).post("/signing/recover").send({invitation});
      const unknown = await supertest(two.app)
        .post("/signing/recover")
        .send({invitation: "w".repeat(43)});
      expect(res.status).toBe(200);
      expect(unwrap(res.body)).toEqual(unwrap(unknown.body));
      expect(two.fixture.outbox.length).toBe(before);
      // Recover queues nothing for a signed recipient, so nothing can slip out on a later flush.
      expect(await queuedMailCount(two.envelopeId)).toBe(queuedBefore);
      await two.signing.deliverPending(two.envelopeId);
      expect(two.fixture.outbox.slice(before)).toEqual([]);
    });

    it("sends nothing after the envelope is voided or finished", async () => {
      await harness.sender.post(`/signing/${harness.envelopeId}/void`).send({}).expect(200);
      const before = harness.fixture.outbox.length;
      const res = await supertest(harness.app)
        .post("/signing/recover")
        .send({invitation: harness.invitation});
      expect(res.status).toBe(200);
      expect(harness.fixture.outbox.length).toBe(before);
    });
  });
});
