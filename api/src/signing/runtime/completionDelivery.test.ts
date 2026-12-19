import {afterEach, beforeEach, describe, expect, it, setSystemTime} from "bun:test";
import type express from "express";
import {DateTime} from "luxon";
import {PDFDocument} from "pdf-lib";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "../../auth";
import {TerrenoApp} from "../../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../../tests";
import type {SigningPorts} from "../contracts";
import {prepare} from "../renderer/prepare";
import {SigningApp} from "../signingApp";
import {SigningEnvelope} from "../signingEnvelope";
import {createFixtureSigningPorts, type FixtureSentMail} from "../tests/fixturePorts";

// Contract under test (T8 brief, "configured host"): with the production-shaped ports wired
// (real renderer, create-only storage) a plain SigningApp carries two signers over HTTP to a
// completed envelope. Completion stamps `final/<id>/final.pdf`, then mails each participant a
// single-use retrieval invitation (24 hours, fresh code on challenge). A guest session from it
// downloads the final PDF through `POST /signing/:id/retrieve {kind: "final"}`. The owner's
// `POST /signing/:id/resend {participantId}` on a completed envelope mails a fresh retrieval
// invitation to the frozen address only and revokes older links.
// Retention (host supplied): `new SigningApp({ports, retention: {periodDays, isHeld}})` and
// Drain (host supplied): `new SigningApp({ports, drain: () => boolean})`. While it returns true the
// routes stay registered but `start` and `send` answer 503; guest signing, status and retrieval of
// envelopes that already exist keep working.
// `app.disposeExpired({now})` -> `{disposed, held}`. Disposal deletes the envelope's objects through
// the storage port's `delete(key)`, keeps a content-free `disposedAt` record, and ends guest access.

const typedUserModel = UserModel as unknown as AuthUserModel;

const unwrap = (body: {data?: unknown}): Record<string, unknown> =>
  (body.data ?? body) as Record<string, unknown>;

const buildPdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 160]);
  return Buffer.from(await doc.save());
};

interface Storage {
  delete: (key: string) => Promise<void>;
  get: (key: string) => Promise<Buffer | undefined>;
  objects: Map<string, Buffer>;
  put: (key: string, bytes: Buffer) => Promise<void>;
}

const createStorage = (): Storage => {
  const storage: Storage = {
    delete: async (key) => {
      storage.objects.delete(key);
    },
    get: async (key) => storage.objects.get(key),
    objects: new Map(),
    put: async (key, bytes) => {
      if (storage.objects.has(key)) {
        throw new Error(`object ${key} already exists`);
      }
      storage.objects.set(key, bytes);
    },
  };
  return storage;
};

interface Harness {
  addEnvelope: () => Promise<{
    envelopeId: string;
    signAll: () => Promise<void>;
    signingInvites: Record<string, string>;
  }>;
  app: express.Application;
  envelopeId: string;
  mail: FixtureSentMail[];
  signingApp: SigningApp;
  sender: Awaited<ReturnType<typeof authAsUser>>;
  storage: Storage;
  signAll: () => Promise<void>;
  signingInvites: Record<string, string>;
}

interface BuildOptions {
  drain?: () => boolean;
  failMailOnce?: boolean;
  isHeld?: () => Promise<boolean>;
}

const PARTICIPANTS = [
  {email: "a@example.com", id: "p1", name: "Ann"},
  {email: "b@example.com", id: "p2", name: "Bob"},
];

const mailTo = (mail: FixtureSentMail[], to: string): FixtureSentMail[] =>
  mail.filter((m) => m.to === to);

const buildHarness = async (options: BuildOptions = {}): Promise<Harness> => {
  const fixture = createFixtureSigningPorts();
  const storage = createStorage();
  const mail: FixtureSentMail[] = [];
  let hasFailed = false;
  const ports = {
    ...fixture.ports,
    mail: {
      send: async (message: FixtureSentMail): Promise<void> => {
        mail.push(message);
        // The provider accepted the message but the process died before the ack was stored.
        if (options.failMailOnce && !hasFailed && mail.filter((m) => m.invitation).length > 2) {
          hasFailed = true;
          throw new Error("crash after provider acceptance");
        }
      },
    },
    renderer: {
      prepare: async ({envelopeId}: {envelopeId: string}) => {
        const prepared = await prepare({envelopeId, storage});
        return {pages: prepared.pages.map(({height, width}) => ({height, width}))};
      },
    },
    storage,
  } as unknown as SigningPorts;
  const signingApp = new SigningApp({
    drain: options.drain,
    ports,
    retention: {isHeld: options.isHeld ?? (async () => false), periodDays: 30},
  } as unknown as ConstructorParameters<typeof SigningApp>[0]);
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(signingApp);
  const app = terreno.build();
  const sender = await authAsUser(app, "admin");

  const createSentEnvelope = async (): Promise<{
    envelopeId: string;
    signAll: () => Promise<void>;
    signingInvites: Record<string, string>;
  }> => {
    const mailBefore = mail.length;
    const started = await sender.post("/signing/start").send({}).expect(200);
    const envelopeId = String(unwrap(started.body).id);
    storage.objects.set(`staging/${envelopeId}`, await buildPdf());
    const prepared = await sender.post(`/signing/${envelopeId}/prepare`).send({revision: 0});
    expect(prepared.status).toBe(200);
    await sender
      .post(`/signing/${envelopeId}/saveDraft`)
      .send({
        participants: PARTICIPANTS,
        revision: unwrap(prepared.body).revision,
        spots: PARTICIPANTS.map((p, index) => ({
          h: 0.1,
          id: `s${index + 1}`,
          label: "Sig",
          page: 0,
          participantId: p.id,
          type: "signature",
          w: 0.3,
          x: 0.1,
          y: 0.1 + index * 0.3,
        })),
      })
      .expect(200);
    const draft = await sender.get(`/signing/${envelopeId}/draft`).expect(200);
    await sender
      .post(`/signing/${envelopeId}/send`)
      .send({revision: unwrap(draft.body).revision})
      .expect(200);
    const signingInvites: Record<string, string> = {};
    for (const p of PARTICIPANTS) {
      signingInvites[p.id] = String(
        mailTo(mail.slice(mailBefore), p.email).find((m) => m.invitation)?.invitation
      );
    }

    const signAll = async (): Promise<void> => {
      for (const [index, p] of PARTICIPANTS.entries()) {
        const agent = await verify(app, mail, signingInvites[p.id]);
        const review = unwrap((await agent.post("/signing/review").send({}).expect(200)).body);
        await agent
          .post("/signing/sign")
          .send({
            acceptedDisclosure: true,
            digest: review.digest,
            fields: [{id: `s${index + 1}`, mark: {kind: "typed", text: p.name}}],
            intent: true,
            previewDigest: review.previewDigest,
            requestId: `req-${p.id}`,
          })
          .expect(200);
      }
    };
    return {envelopeId, signAll, signingInvites};
  };
  const {envelopeId, signAll, signingInvites} = await createSentEnvelope();
  return {
    addEnvelope: createSentEnvelope,
    app,
    envelopeId,
    mail,
    sender,
    signAll,
    signingApp,
    signingInvites,
    storage,
  };
};

const latest = (mail: FixtureSentMail[], key: "code" | "invitation"): string | undefined =>
  [...mail].reverse().find((m) => m[key])?.[key];

const verify = async (
  app: express.Application,
  mail: FixtureSentMail[],
  invitation: string
): Promise<ReturnType<typeof supertest.agent>> => {
  const agent = supertest.agent(app);
  await agent.post("/signing/challenge").send({invitation}).expect(200);
  await agent
    .post("/signing/verify")
    .send({code: latest(mail, "code"), invitation})
    .expect(200);
  return agent;
};

/** Retrieval invitations mailed to one address after completion began (`since` = mail count). */
const retrievalInvitation = (mail: FixtureSentMail[], to: string, since: number): string => {
  const found = mail.slice(since).find((m) => m.to === to && m.invitation);
  if (!found?.invitation) {
    throw new Error(`no retrieval invitation for ${to}`);
  }
  return found.invitation;
};

describe("completed envelope delivery", () => {
  beforeEach(async () => {
    await setupDb();
    // setupDb keeps earlier tests' envelopes; retention counts every expired envelope.
    await SigningEnvelope.deleteMany({});
  });

  afterEach(() => {
    setSystemTime();
  });

  it("completes over HTTP: final.pdf is stored and each participant gets one retrieval invitation", async () => {
    const h = await buildHarness();
    const before = h.mail.length;
    await h.signAll();
    const finalPdf = h.storage.objects.get(`final/${h.envelopeId}/final.pdf`);
    expect(finalPdf?.subarray(0, 5).toString()).toBe("%PDF-");
    expect(h.storage.objects.has(`final/${h.envelopeId}/manifest.json`)).toBe(true);
    const status = await h.sender.get(`/signing/${h.envelopeId}/status`).expect(200);
    expect(unwrap(status.body).status).toBe("completed");
    for (const p of PARTICIPANTS) {
      const invitations = h.mail
        .slice(before)
        .filter((m) => m.to === p.email && m.invitation && m.invitation !== h.signingInvites[p.id]);
      expect(invitations).toHaveLength(1);
    }
  });

  it("serves the final PDF to a verified recipient as a private attachment, never a redirect", async () => {
    const h = await buildHarness();
    const before = h.mail.length;
    await h.signAll();
    await supertest(h.app)
      .post(`/signing/${h.envelopeId}/retrieve`)
      .send({kind: "final"})
      .expect(401);
    const guest = await verify(h.app, h.mail, retrievalInvitation(h.mail, "a@example.com", before));
    const res = await guest
      .post(`/signing/${h.envelopeId}/retrieve`)
      .send({kind: "final"})
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.headers.location).toBeUndefined();
    expect(
      (res.body as Buffer).equals(
        h.storage.objects.get(`final/${h.envelopeId}/final.pdf`) as Buffer
      )
    ).toBe(true);
  });

  it("makes the retrieval invitation single-use", async () => {
    const h = await buildHarness();
    const before = h.mail.length;
    await h.signAll();
    const link = retrievalInvitation(h.mail, "a@example.com", before);
    await verify(h.app, h.mail, link);
    await supertest(h.app).post("/signing/challenge").send({invitation: link}).expect(401);
  });

  it("expires the retrieval invitation after 24 hours", async () => {
    const h = await buildHarness();
    const before = h.mail.length;
    await h.signAll();
    const link = retrievalInvitation(h.mail, "a@example.com", before);
    setSystemTime(DateTime.now().plus({hours: 25}).toJSDate());
    await supertest(h.app).post("/signing/challenge").send({invitation: link}).expect(401);
  });

  it("retries a completion mail after provider acceptance with the same delivery id and link", async () => {
    const h = await buildHarness({failMailOnce: true});
    const before = h.mail.length;
    await h.signAll();
    await h.signingApp.deliverPending(h.envelopeId);
    const sent = h.mail.slice(before).filter((m) => m.invitation);
    const byAddress = new Map<string, FixtureSentMail[]>();
    for (const m of sent) {
      byAddress.set(m.to, [...(byAddress.get(m.to) ?? []), m]);
    }
    const retried = [...byAddress.values()].find((list) => list.length > 1);
    expect(retried).toBeDefined();
    const [first, second] = retried as FixtureSentMail[];
    expect(second.deliveryId).toBe(first.deliveryId);
    expect(second.invitation).toBe(first.invitation);
    // Delivering again after the ack sends nothing more.
    const count = h.mail.length;
    await h.signingApp.deliverPending(h.envelopeId);
    expect(h.mail.length).toBe(count);
  });

  describe("owner resend for completed participants", () => {
    it("mails a fresh retrieval invitation to the frozen address and revokes the old link", async () => {
      const h = await buildHarness();
      const before = h.mail.length;
      await h.signAll();
      const oldLink = retrievalInvitation(h.mail, "a@example.com", before);
      const mark = h.mail.length;
      await h.sender
        .post(`/signing/${h.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const fresh = h.mail.slice(mark).filter((m) => m.invitation);
      expect(fresh).toHaveLength(1);
      expect(fresh[0].to).toBe("a@example.com");
      expect(fresh[0].invitation).not.toBe(oldLink);
      await supertest(h.app).post("/signing/challenge").send({invitation: oldLink}).expect(401);
      const guest = await verify(h.app, h.mail, fresh[0].invitation as string);
      await guest.post(`/signing/${h.envelopeId}/retrieve`).send({kind: "final"}).expect(200);
    });

    it("never accepts an address override", async () => {
      const h = await buildHarness();
      await h.signAll();
      await h.sender
        .post(`/signing/${h.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const mark = h.mail.length;
      const res = await h.sender
        .post(`/signing/${h.envelopeId}/resend`)
        .send({email: "attacker@example.com", participantId: "p2"});
      expect([200, 400]).toContain(res.status);
      expect(h.mail.slice(mark).some((m) => m.to === "attacker@example.com")).toBe(false);
    });

    it("hides the envelope from a different owner", async () => {
      const h = await buildHarness();
      await h.signAll();
      await h.sender
        .post(`/signing/${h.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(200);
      const stranger = await authAsUser(h.app, "notAdmin");
      await stranger
        .post(`/signing/${h.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(404);
    });

    it("throttles repeated resends per participant", async () => {
      const h = await buildHarness();
      await h.signAll();
      const statuses: number[] = [];
      for (let i = 0; i < 15; i++) {
        const res = await h.sender
          .post(`/signing/${h.envelopeId}/resend`)
          .send({participantId: "p1"});
        statuses.push(res.status);
      }
      expect(statuses[0]).toBe(200);
      expect(statuses).toContain(429);
    });

    it("throttles resends per IP across different participants and envelopes", async () => {
      const h = await buildHarness();
      const second = await h.addEnvelope();
      const third = await h.addEnvelope();
      const fourth = await h.addEnvelope();
      await h.signAll();
      await second.signAll();
      await third.signAll();
      await fourth.signAll();
      // 8 (envelope, participant) pairs at 4 resends each stays under the 5-per-participant cap,
      // so a 429 below can only come from the owner IP's shared allowance (30 per window).
      const targets = [
        {envelopeId: h.envelopeId, participantId: "p1"},
        {envelopeId: h.envelopeId, participantId: "p2"},
        {envelopeId: second.envelopeId, participantId: "p1"},
        {envelopeId: second.envelopeId, participantId: "p2"},
        {envelopeId: third.envelopeId, participantId: "p1"},
        {envelopeId: third.envelopeId, participantId: "p2"},
        {envelopeId: fourth.envelopeId, participantId: "p1"},
        {envelopeId: fourth.envelopeId, participantId: "p2"},
      ];
      const statuses: number[] = [];
      for (let round = 0; round < 4; round++) {
        for (const target of targets) {
          const res = await h.sender
            .post(`/signing/${target.envelopeId}/resend`)
            .send({participantId: target.participantId});
          statuses.push(res.status);
        }
      }
      expect(statuses[0]).toBe(200);
      expect(statuses).toContain(429);
    });
  });

  describe("retention", () => {
    const afterRetention = (): void => {
      setSystemTime(DateTime.now().plus({days: 31}).toJSDate());
    };

    it("keeps everything inside the retention period", async () => {
      const h = await buildHarness();
      await h.signAll();
      const result = await h.signingApp.disposeExpired({now: DateTime.now().plus({days: 29})});
      expect(result.disposed).toBe(0);
      expect(h.storage.objects.has(`final/${h.envelopeId}/final.pdf`)).toBe(true);
    });

    it("keeps an envelope under legal hold past the period", async () => {
      const h = await buildHarness({isHeld: async () => true});
      await h.signAll();
      const result = await h.signingApp.disposeExpired({now: DateTime.now().plus({days: 31})});
      expect(result.disposed).toBe(0);
      expect(result.held).toBeGreaterThan(0);
      expect(h.storage.objects.has(`final/${h.envelopeId}/final.pdf`)).toBe(true);
    });

    it("disposes of objects after the period and denies retrieval", async () => {
      const h = await buildHarness();
      const before = h.mail.length;
      await h.signAll();
      const guest = await verify(
        h.app,
        h.mail,
        retrievalInvitation(h.mail, "a@example.com", before)
      );
      const result = await h.signingApp.disposeExpired({now: DateTime.now().plus({days: 31})});
      expect(result.disposed).toBe(1);
      expect([...h.storage.objects.keys()].filter((k) => k.includes(h.envelopeId))).toEqual([]);
      // Resend is checked before the clock moves: the owner's access token would have expired.
      await h.sender
        .post(`/signing/${h.envelopeId}/resend`)
        .send({participantId: "p1"})
        .expect(404);
      afterRetention();
      await guest.post(`/signing/${h.envelopeId}/retrieve`).send({kind: "final"}).expect(404);
    });
  });

  describe("drain mode", () => {
    it("rejects new sends while existing envelopes finish and stay retrievable", async () => {
      let isDraining = false;
      const h = await buildHarness({drain: () => isDraining});
      // A second draft prepared before the switch cannot be sent once draining.
      const draftStart = await h.sender.post("/signing/start").send({}).expect(200);
      const draftId = String(unwrap(draftStart.body).id);
      h.storage.objects.set(`staging/${draftId}`, await buildPdf());
      const prepared = await h.sender.post(`/signing/${draftId}/prepare`).send({revision: 0});
      await h.sender
        .post(`/signing/${draftId}/saveDraft`)
        .send({
          participants: [PARTICIPANTS[0]],
          revision: unwrap(prepared.body).revision,
          spots: [
            {
              h: 0.1,
              id: "d1",
              label: "Sig",
              page: 0,
              participantId: "p1",
              type: "signature",
              w: 0.3,
              x: 0.1,
              y: 0.1,
            },
          ],
        })
        .expect(200);
      const draft = await h.sender.get(`/signing/${draftId}/draft`).expect(200);
      const before = h.mail.length;

      isDraining = true;
      await h.sender.post("/signing/start").send({}).expect(503);
      await h.sender
        .post(`/signing/${draftId}/send`)
        .send({revision: unwrap(draft.body).revision})
        .expect(503);
      expect(mailTo(h.mail.slice(before), "a@example.com")).toEqual([]);

      // The envelope sent before the switch still completes and can be retrieved.
      await h.signAll();
      await h.sender.get(`/signing/${h.envelopeId}/status`).expect(200);
      const guest = await verify(
        h.app,
        h.mail,
        retrievalInvitation(h.mail, "a@example.com", before)
      );
      const res = await guest
        .post(`/signing/${h.envelopeId}/retrieve`)
        .send({kind: "final"})
        .expect(200);
      expect(res.headers["cache-control"]).toContain("no-store");

      isDraining = false;
      await h.sender.post("/signing/start").send({}).expect(200);
    });
  });
});
