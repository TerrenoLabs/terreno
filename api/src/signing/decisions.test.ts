import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import {DateTime} from "luxon";
import type supertest from "supertest";

import type {UserModel as AuthUserModel} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {expire} from "./deadlines";
import {decline, review, type SignInput, sign, voidEnvelope} from "./decisions";
import {SigningApp} from "./signingApp";
import {SigningEnvelope} from "./signingEnvelope";
import {createFixtureSigningPorts, FIXTURE_PDF} from "./tests/fixturePorts";

const typedUserModel = UserModel as unknown as AuthUserModel;
// Domain functions throw APIError; assert its exact HTTP status.
const expectAPIError = async (run: () => Promise<unknown>, status: number): Promise<void> => {
  let thrown: unknown;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  expect((thrown as {status?: number} | undefined)?.status).toBe(status);
};

type Agent = ReturnType<typeof supertest.agent>;

// 1x1 transparent PNG
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
interface Mark {
  kind: string;
  png?: string;
  text?: string;
}
const drawn: Mark = {kind: "drawn", png: PNG_1X1};
const typed = (text: string): Mark => ({kind: "typed", text});

const spot = (
  id: string,
  participantId: string,
  y: number,
  type = "signature",
  size: {h: number; w: number} = {h: 0.1, w: 0.3}
) => ({
  h: size.h,
  id,
  label: id,
  page: 0,
  participantId,
  type,
  w: size.w,
  x: 0.1,
  y,
});

const body = (res: {body: {data?: unknown}}): Record<string, unknown> =>
  (res.body.data ?? res.body) as Record<string, unknown>;

interface Sent {
  fixture: ReturnType<typeof createFixtureSigningPorts>;
  id: string;
  jobs: {envelopeId: string; kind: string}[];
  sender: Agent;
}

const sendEnvelope = async (
  participants: {email: string; id: string; name: string}[],
  spots: unknown[],
  app?: express.Application
): Promise<Sent> => {
  const fixture = createFixtureSigningPorts();
  const jobs: {envelopeId: string; kind: string}[] = [];
  fixture.ports.jobs.enqueue = async (job) => {
    jobs.push(job);
  };
  const terreno = new TerrenoApp({skipListen: true, userModel: typedUserModel});
  terreno.register(new SigningApp({ports: fixture.ports}));
  const built = app ?? terreno.build();
  const sender = await authAsUser(built, "admin");
  const started = await sender.post("/signing/start").send({}).expect(200);
  const id = body(started).id as string;
  await fixture.stageUpload(id, FIXTURE_PDF);
  const prepared = await sender.post(`/signing/${id}/prepare`).send({revision: 0}).expect(200);
  await sender
    .post(`/signing/${id}/saveDraft`)
    .send({participants, revision: body(prepared).revision, spots})
    .expect(200);
  const draft = await sender.get(`/signing/${id}/draft`).expect(200);
  await sender
    .post(`/signing/${id}/send`)
    .send({revision: body(draft).revision})
    .expect(200);
  return {fixture, id, jobs, sender};
};

const ann = {email: "ann@example.com", id: "p1", name: "Ann"};
const bo = {email: "bo@example.com", id: "p2", name: "Bo"};

const signInput = async (
  envelopeId: string,
  participantId: string,
  fields: {id: string; mark: Mark}[],
  requestId = `req-${participantId}`
): Promise<SignInput> => {
  const reviewed = await review({envelopeId, participantId});
  return {
    acceptedDisclosure: true,
    digest: reviewed.digest,
    envelopeId,
    fields,
    intent: true,
    participantId,
    previewDigest: reviewed.previewDigest,
    requestId,
  };
};

const finalizationJobs = (jobs: {kind: string}[]) =>
  jobs.filter((job) => job.kind === "finalize" || job.kind === "completed");

describe("signing decisions", () => {
  beforeEach(async () => {
    await setupDb();
    // setupDb does not clear envelopes; expire() counts every sent envelope.
    await SigningEnvelope.deleteMany({});
  });

  it("review returns the frozen digest and only the participant's own assignments", async () => {
    const {id} = await sendEnvelope([ann, bo], [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]);
    const reviewed = await review({envelopeId: id, participantId: "p1"});
    expect(typeof reviewed.digest).toBe("string");
    expect(reviewed.assignments.map((a: {id: string}) => a.id)).toEqual(["s1"]);
  });

  it("signs with a drawn mark and a typed name, recording a decision for each spot", async () => {
    const {id} = await sendEnvelope(
      [ann],
      [spot("s1", "p1", 0.1), spot("s2", "p1", 0.3, "initials")]
    );
    await sign(
      await signInput(id, "p1", [
        {id: "s1", mark: drawn},
        {id: "s2", mark: typed("AB")},
      ])
    );
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks.map((m) => m.id).sort()).toEqual(["s1", "s2"]);
  });

  it("rejects a sign without the review digest, disclosure acceptance, or intent", async () => {
    const {id} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const good = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await expectAPIError(() => sign({...good, digest: "wrong"}), 409);
    await expectAPIError(() => sign({...good, acceptedDisclosure: false}), 422);
    await expectAPIError(() => sign({...good, intent: false}), 422);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(0);
  });

  it("rejects a missing, extra, or foreign spot with no partial decision", async () => {
    const {id} = await sendEnvelope([ann, bo], [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]);
    const good = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await expectAPIError(() => sign({...good, fields: []}), 422);
    await expectAPIError(
      () =>
        sign({
          ...good,
          fields: [
            {id: "s1", mark: drawn},
            {id: "s2", mark: drawn},
          ],
        }),
      422
    );
    await expectAPIError(() => sign({...good, fields: [{id: "s2", mark: drawn}]}), 422);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(0);
  });

  it("rejects a corrupt or oversized PNG and an empty typed name", async () => {
    const {id} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const good = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await expectAPIError(
      () => sign({...good, fields: [{id: "s1", mark: {kind: "drawn", png: "bm90YXBuZw=="}}]}),
      422
    );
    const huge = Buffer.alloc(6 * 1024 * 1024, 1).toString("base64");
    await expectAPIError(
      () => sign({...good, fields: [{id: "s1", mark: {kind: "drawn", png: huge}}]}),
      422
    );
    await expectAPIError(() => sign({...good, fields: [{id: "s1", mark: typed("  ")}]}), 422);
  });

  it("rejects impossible dates and text overflow, accepts valid entries", async () => {
    const {id} = await sendEnvelope(
      [ann],
      [spot("s1", "p1", 0.1), spot("s2", "p1", 0.3, "date"), spot("s3", "p1", 0.5, "text")]
    );
    const value = (text: string) => ({kind: "value", text});
    const base = await signInput(id, "p1", []);
    const fields = (date: string, text: string) => [
      {id: "s1", mark: drawn},
      {id: "s2", mark: value(date)},
      {id: "s3", mark: value(text)},
    ];
    await expectAPIError(() => sign({...base, fields: fields("2026-02-30", "ok")}), 422);
    await expectAPIError(() => sign({...base, fields: fields("not-a-date", "ok")}), 422);
    await expectAPIError(() => sign({...base, fields: fields("2026-02-01", "x".repeat(121))}), 422);
    await sign({...base, fields: fields("2026-02-01", "x".repeat(120))});
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(3);
  });

  it("stores a value that starts with a dollar sign exactly as entered", async () => {
    const {id} = await sendEnvelope([ann], [spot("s1", "p1", 0.1), spot("s2", "p1", 0.3, "text")]);
    const dollarValue = {kind: "value", text: "$status"};
    await sign(
      await signInput(id, "p1", [
        {id: "s1", mark: drawn},
        {id: "s2", mark: dollarValue},
      ])
    );
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks.find((m) => m.id === "s2")?.mark).toEqual(dollarValue);
    expect(doc.status).toBe("finalizing");
  });

  it("rejects a sign that omits the preview digest", async () => {
    const {id} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const good = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    expect(typeof good.previewDigest).toBe("string");
    const {previewDigest: _omitted, ...withoutPreview} = good;
    let thrown: unknown;
    try {
      await sign(withoutPreview as SignInput);
    } catch (error) {
      thrown = error;
    }
    expect([409, 422]).toContain((thrown as {status: number}).status);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(0);
  });

  it("rejects a typed name that overflows its spot rectangle at the pinned font", async () => {
    const {id} = await sendEnvelope(
      [ann],
      [
        spot("s1", "p1", 0.1, "signature", {h: 0.1, w: 0.3}),
        spot("s2", "p1", 0.3, "signature", {h: 0.1, w: 0.01}),
      ]
    );
    const base = await signInput(id, "p1", []);
    // 80 wide glyphs pass a character limit but cannot fit 30% of the page width.
    await expectAPIError(
      () =>
        sign({
          ...base,
          fields: [
            {id: "s1", mark: typed("W".repeat(80))},
            {id: "s2", mark: drawn},
          ],
        }),
      422
    );
    // Even a short name cannot fit a 1%-wide spot.
    await expectAPIError(
      () =>
        sign({
          ...base,
          fields: [
            {id: "s1", mark: drawn},
            {id: "s2", mark: typed("Ann")},
          ],
        }),
      422
    );
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(0);
    await sign({
      ...base,
      fields: [
        {id: "s1", mark: typed("Ann")},
        {id: "s2", mark: drawn},
      ],
    });
    const signed = await SigningEnvelope.findExactlyOne({_id: id});
    expect(signed.marks).toHaveLength(2);
  });

  it("rejects altered preview digests", async () => {
    const {id} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const good = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await expectAPIError(() => sign({...good, previewDigest: "0".repeat(64)}), 409);
  });

  it("returns the original result for an identical retry and conflicts on altered reuse", async () => {
    const {id, jobs} = await sendEnvelope(
      [ann, bo],
      [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
    );
    const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    const first = await sign(input);
    const again = await sign(input);
    expect(again).toEqual(first);
    await expectAPIError(() => sign({...input, fields: [{id: "s1", mark: typed("Ann")}]}), 409);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(1);
    expect(finalizationJobs(jobs)).toHaveLength(0);
  });

  it("queues exactly one finalization when the last two signers race", async () => {
    const {id, jobs} = await sendEnvelope(
      [ann, bo],
      [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
    );
    const a = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    const b = await signInput(id, "p2", [{id: "s2", mark: drawn}]);
    const results = await Promise.allSettled([sign(a), sign(b)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.status).toBe("finalizing");
    expect(doc.marks.map((m) => m.id).sort()).toEqual(["s1", "s2"]);
    expect(finalizationJobs(jobs)).toHaveLength(1);
  });

  it("collapses duplicate clicks into one decision", async () => {
    const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await Promise.allSettled([sign(input), sign(input), sign(input)]);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.marks).toHaveLength(1);
    expect(finalizationJobs(jobs)).toHaveLength(1);
  });

  it("orders decline against the last signature with one valid outcome and no orphan marks", async () => {
    const {id, jobs} = await sendEnvelope(
      [ann, bo],
      [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
    );
    await sign(await signInput(id, "p1", [{id: "s1", mark: drawn}]));
    const last = await signInput(id, "p2", [{id: "s2", mark: drawn}]);
    const [signed, declined] = await Promise.allSettled([
      sign(last),
      decline({envelopeId: id, participantId: "p2", requestId: "decline-1"}),
    ]);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    if (signed.status === "fulfilled") {
      expect(declined.status).toBe("rejected");
      expect(doc.status).toBe("finalizing");
      expect(finalizationJobs(jobs)).toHaveLength(1);
    } else {
      expect(declined.status).toBe("fulfilled");
      expect(doc.status).not.toBe("finalizing");
      expect(doc.status).not.toBe("completed");
      expect(finalizationJobs(jobs)).toHaveLength(0);
      expect(doc.marks.filter((m) => m.id === "s2")).toHaveLength(0);
    }
  });

  // A race lands in one order: the sign wins (finalizing, one job, closer refused) or the
  // closer wins (closed status, sign refused with 409, no mark, no job). Anything else is
  // an orphan decision. Several rounds widen the window between commit and status flip.
  const RACE_ROUNDS = 5;

  const expectSignWonOrLost = async ({
    closedStatus,
    closerWon,
    id,
    jobs,
    signed,
  }: {
    closedStatus: "voided" | "expired";
    closerWon: boolean;
    id: string;
    jobs: {kind: string}[];
    signed: PromiseSettledResult<unknown>;
  }): Promise<void> => {
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    if (signed.status === "fulfilled") {
      expect(closerWon).toBe(false);
      expect(["finalizing", "completed"]).toContain(doc.status);
      expect(doc.marks.map((m) => m.id)).toEqual(["s1"]);
      expect(finalizationJobs(jobs)).toHaveLength(1);
      return;
    }
    expect((signed.reason as {status?: number}).status).toBe(409);
    expect(closerWon).toBe(true);
    expect(doc.status).toBe(closedStatus);
    expect(doc.marks).toHaveLength(0);
    expect(finalizationJobs(jobs)).toHaveLength(0);
  };

  it("orders void against the last signature with one valid outcome and no orphan marks", async () => {
    for (let round = 0; round < RACE_ROUNDS; round++) {
      const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
      const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
      const {ownerId} = await SigningEnvelope.findExactlyOne({_id: id});
      const [signed, voided] = await Promise.allSettled([
        sign(input),
        voidEnvelope({envelopeId: id, ownerId}),
      ]);
      if (voided.status === "rejected") {
        expect((voided.reason as {status?: number}).status).toBe(409);
      }
      await expectSignWonOrLost({
        closedStatus: "voided",
        closerWon: voided.status === "fulfilled",
        id,
        jobs,
        signed,
      });
    }
  });

  it("orders deadline expiry against the last signature with one valid outcome and no orphan marks", async () => {
    for (let round = 0; round < RACE_ROUNDS; round++) {
      await SigningEnvelope.deleteMany({});
      const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
      const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
      const late = DateTime.utc().plus({years: 5});
      const [signed, expired] = await Promise.allSettled([sign(input), expire({now: late})]);
      expect(expired.status).toBe("fulfilled");
      const expiredCount = expired.status === "fulfilled" ? expired.value.expired : -1;
      expect([0, 1]).toContain(expiredCount);
      await expectSignWonOrLost({
        closedStatus: "expired",
        closerWon: expiredCount === 1,
        id,
        jobs,
        signed,
      });
    }
  });

  // The final two signers race a closer. Valid orderings: both signatures commit before the
  // closer (finalizing, one job, closer refused) or the closer commits first (closed status,
  // no job, every refused signature leaves no mark). A closed envelope whose participants all
  // signed is an orphan decision; so is a fulfilled sign without a mark, or a mark without one.
  const TWO_SIGNER_ROUNDS = 20;

  const raceTwoSigners = async (
    closer: (ctx: {id: string; ownerId: string}) => Promise<boolean>,
    closedStatus: "voided" | "declined" | "expired"
  ): Promise<void> => {
    for (let round = 0; round < TWO_SIGNER_ROUNDS; round++) {
      await SigningEnvelope.deleteMany({});
      const {id, jobs} = await sendEnvelope(
        [ann, bo],
        [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
      );
      const a = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
      const b = await signInput(id, "p2", [{id: "s2", mark: drawn}]);
      const {ownerId} = await SigningEnvelope.findExactlyOne({_id: id});
      const [signedA, signedB, closed] = await Promise.allSettled([
        sign(a),
        sign(b),
        closer({id, ownerId}),
      ]);
      const doc = await SigningEnvelope.findExactlyOne({_id: id});
      const settled = [
        {participantId: "p1", result: signedA, spotId: "s1"},
        {participantId: "p2", result: signedB, spotId: "s2"},
      ];
      for (const {result} of settled) {
        if (result.status === "rejected") {
          expect((result.reason as {status?: number}).status).toBe(409);
        }
      }
      const fulfilledSpots = settled
        .filter(({result}) => result.status === "fulfilled")
        .map(({spotId}) => spotId)
        .sort();
      const fulfilledParticipants = settled
        .filter(({result}) => result.status === "fulfilled")
        .map(({participantId}) => participantId)
        .sort();
      expect(doc.marks.map((m: {id: string}) => m.id).sort()).toEqual(fulfilledSpots);
      const signedParticipants = (doc.participants as {id: string; signedAt?: unknown}[])
        .filter((participant) => Boolean(participant.signedAt))
        .map((participant) => participant.id)
        .sort();
      expect(signedParticipants).toEqual(fulfilledParticipants);
      const closerWon = closed.status === "fulfilled" && closed.value;
      if (closed.status === "rejected") {
        expect((closed.reason as {status?: number}).status).toBe(409);
      }
      if (fulfilledSpots.length === 2) {
        expect(closerWon).toBe(false);
        expect(["finalizing", "completed"]).toContain(doc.status);
        expect(finalizationJobs(jobs)).toHaveLength(1);
        continue;
      }
      expect(closerWon).toBe(true);
      expect(doc.status).toBe(closedStatus);
      expect(finalizationJobs(jobs)).toHaveLength(0);
    }
  };

  it("orders void against the final two racing signers with no orphan decisions", async () => {
    await raceTwoSigners(async ({id, ownerId}) => {
      await voidEnvelope({envelopeId: id, ownerId});
      return true;
    }, "voided");
  });

  it("orders decline against the final two racing signers with no orphan decisions", async () => {
    await raceTwoSigners(async ({id}) => {
      await decline({envelopeId: id, participantId: "p2", requestId: "decline-race"});
      return true;
    }, "declined");
  });

  it("orders deadline expiry against the final two racing signers with no orphan decisions", async () => {
    await raceTwoSigners(async () => {
      const {expired} = await expire({now: DateTime.utc().plus({years: 5})});
      expect([0, 1]).toContain(expired);
      return expired === 1;
    }, "expired");
  });

  it("refuses void after the last signature has queued finalization", async () => {
    const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    await sign(await signInput(id, "p1", [{id: "s1", mark: drawn}]));
    const {ownerId} = await SigningEnvelope.findExactlyOne({_id: id});
    await expectAPIError(() => voidEnvelope({envelopeId: id, ownerId}), 409);
    expect((await expire({now: DateTime.utc().plus({years: 5})})).expired).toBe(0);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(["finalizing", "completed"]).toContain(doc.status);
    expect(finalizationJobs(jobs)).toHaveLength(1);
  });

  it("ends the envelope permanently on decline and refuses later signatures", async () => {
    const {id, jobs} = await sendEnvelope(
      [ann, bo],
      [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
    );
    const pending = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await decline({envelopeId: id, participantId: "p2", requestId: "decline-1"});
    await expectAPIError(() => sign(pending), 409);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    expect(doc.status).not.toBe("sent");
    expect(doc.marks).toHaveLength(0);
    expect(finalizationJobs(jobs)).toHaveLength(0);
  });

  it("refuses decline from a participant who already signed", async () => {
    const {id} = await sendEnvelope([ann, bo], [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]);
    await sign(await signInput(id, "p1", [{id: "s1", mark: drawn}]));
    await expectAPIError(
      () => decline({envelopeId: id, participantId: "p1", requestId: "decline-2"}),
      409
    );
  });

  it("voids once by the owner, blocks signing afterwards, and hides it from others", async () => {
    const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    await expectAPIError(() => voidEnvelope({envelopeId: id, ownerId: "someone-else"}), 404);
    const doc = await SigningEnvelope.findExactlyOne({_id: id});
    await voidEnvelope({envelopeId: id, ownerId: doc.ownerId});
    await expectAPIError(() => sign(input), 409);
    expect(finalizationJobs(jobs)).toHaveLength(0);
  });

  it("expires envelopes past their deadline and rejects signing after the deadline", async () => {
    const {id, jobs} = await sendEnvelope([ann], [spot("s1", "p1", 0.1)]);
    const input = await signInput(id, "p1", [{id: "s1", mark: drawn}]);
    const early = DateTime.utc().plus({days: 1});
    expect(await expire({now: early})).toEqual({expired: 0});
    const late = DateTime.utc().plus({years: 5});
    const result = await expire({now: late});
    expect(result.expired).toBe(1);
    await expectAPIError(() => sign(input), 409);
    expect((await expire({now: late})).expired).toBe(0);
    expect(finalizationJobs(jobs)).toHaveLength(0);
  });

  it("keeps sender counts, events and queued work in agreement", async () => {
    const {id, jobs, sender} = await sendEnvelope(
      [ann, bo],
      [spot("s1", "p1", 0.1), spot("s2", "p2", 0.3)]
    );
    await sign(await signInput(id, "p1", [{id: "s1", mark: drawn}]));
    let status = body(await sender.get(`/signing/${id}/status`).expect(200));
    expect(status.status).toBe("sent");
    expect(finalizationJobs(jobs)).toHaveLength(0);
    await sign(await signInput(id, "p2", [{id: "s2", mark: drawn}]));
    status = body(await sender.get(`/signing/${id}/status`).expect(200));
    expect(["finalizing", "completed"]).toContain(status.status as string);
    expect(finalizationJobs(jobs)).toHaveLength(1);
  });
});
