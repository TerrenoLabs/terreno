import {beforeEach, describe, expect, it} from "bun:test";
import {createHash} from "node:crypto";
import {PDFiumLibrary} from "@hyzyla/pdfium";
import {PDFDocument, rgb} from "pdf-lib";
import {PNG} from "pngjs";

import {setupDb} from "../../tests";
import type {SigningEnvelopeStatus} from "../../types/models/signingTypes";
import type {SigningPorts} from "../contracts";
import {SigningAuditEvent} from "../evidence/audit";
import {prepare} from "../renderer/prepare";
import {SigningEnvelope} from "../signingEnvelope";
import {acceptAll} from "../tests/acceptance";
import {createFixtureSigningPorts} from "../tests/fixturePorts";
import {finalize} from "./finalize";

// Contract under test (brief): finalize(envelopeId, {jobs, signer, storage}) is the durable
// "finalize" job. It reads the review page images prepare() stored at
// `review/<id>/page-<n>.png` (1 pixel per PDF point), stamps every approved mark from
// `envelope.marks` onto the frozen page rectangle (spots are normalized, top-left origin, on the
// displayed page; the PDF y axis is inverted), writes `final/<id>/final.pdf` and a sealed
// `final/<id>/manifest.json` create-only, then sets status "completed" and enqueues exactly one
// `{kind: "completed"}` job. Nothing is marked completed or announced before the manifest is sealed.

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const PAGE_SIZES = [
  {height: 160, width: 200},
  {height: 300, width: 120},
];
// 100% opaque so the expected pixel is exact.
const GREEN: [number, number, number] = [0, 160, 0];

const solidPng = (width: number, height: number): string => {
  const png = new PNG({height, width});
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = GREEN[0];
    png.data[i * 4 + 1] = GREEN[1];
    png.data[i * 4 + 2] = GREEN[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png).toString("base64");
};

const buildPdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  PAGE_SIZES.forEach(({width, height}, index) => {
    const page = doc.addPage([width, height]);
    page.drawRectangle({color: rgb(0.85, 0.9, 1), height, width, x: 0, y: 0});
    page.drawRectangle({
      color: index === 0 ? rgb(0.8, 0.2, 0.2) : rgb(0.2, 0.2, 0.8),
      height: 20,
      width: 30,
      x: width - 40,
      y: 10,
    });
  });
  return Buffer.from(await doc.save());
};

interface CreateOnlyStorage {
  failNextPutOf?: string;
  objects: Map<string, Buffer>;
  putCounts: Map<string, number>;
  get: (key: string) => Promise<Buffer | undefined>;
  put: (key: string, bytes: Buffer) => Promise<void>;
}

const createStorage = (): CreateOnlyStorage => {
  const storage: CreateOnlyStorage = {
    get: async (key) => storage.objects.get(key),
    objects: new Map(),
    put: async (key, bytes) => {
      if (storage.objects.has(key)) {
        throw new Error(`object ${key} already exists`);
      }
      if (storage.failNextPutOf === key) {
        storage.failNextPutOf = undefined;
        throw new Error("storage crashed");
      }
      storage.putCounts.set(key, (storage.putCounts.get(key) ?? 0) + 1);
      storage.objects.set(key, bytes);
    },
    putCounts: new Map(),
  };
  return storage;
};

interface Rect {
  h: number;
  w: number;
  x: number;
  y: number;
}

const SPOTS = [
  // top of page 0: proves the inverted PDF y axis
  {h: 0.125, id: "s1", page: 0, participantId: "p1", type: "signature", w: 0.4, x: 0.1, y: 0.0625},
  {h: 0.125, id: "s2", page: 0, participantId: "p1", type: "initials", w: 0.25, x: 0.6, y: 0.5},
  {h: 0.1, id: "s3", page: 1, participantId: "p2", type: "signature", w: 0.5, x: 0.25, y: 0.7},
  {h: 0.1, id: "s4", page: 1, participantId: "p2", type: "text", w: 0.5, x: 0.1, y: 0.1},
  {h: 0.1, id: "s5", page: 1, participantId: "p2", type: "date", w: 0.5, x: 0.1, y: 0.3},
];

const rectOf = (spotId: string): Rect & {page: number} => {
  const spot = SPOTS.find((entry) => entry.id === spotId) as (typeof SPOTS)[number];
  const size = PAGE_SIZES[spot.page];
  return {
    h: spot.h * size.height,
    page: spot.page,
    w: spot.w * size.width,
    x: spot.x * size.width,
    y: spot.y * size.height,
  };
};

const marksFor = (): {id: string; mark: {kind: string; png?: string; text?: string}}[] =>
  SPOTS.map((spot) => {
    const rect = rectOf(spot.id);
    if (spot.type === "signature" || spot.type === "initials") {
      return {id: spot.id, mark: {kind: "drawn", png: solidPng(rect.w, rect.h)}};
    }
    return {id: spot.id, mark: {kind: "typed", text: spot.type === "date" ? "2026-12-18" : "CEO"}};
  });

interface World {
  /** Digest of the frozen record every decision is sealed over. */
  digest: string;
  id: string;
  jobs: {envelopeId: string; kind: string}[];
  original: Buffer;
  ports: Pick<SigningPorts, "jobs" | "signer" | "storage">;
  signCalls: {jobsSoFar: number; status: string}[];
  storage: CreateOnlyStorage;
}

const arrange = async (
  overrides: {
    marks?: ReturnType<typeof marksFor>;
    signerFails?: boolean;
    status?: SigningEnvelopeStatus;
  } = {}
): Promise<World> => {
  const storage = createStorage();
  const original = await buildPdf();
  const envelope = await SigningEnvelope.create({
    digest: "frozen-digest-1",
    marks: overrides.marks ?? marksFor(),
    ownerId: "owner-1",
    pages: PAGE_SIZES,
    participants: [
      {email: "ann@example.com", id: "p1", sessionHashes: [], signedAt: new Date()},
      {email: "bo@example.com", id: "p2", sessionHashes: [], signedAt: new Date()},
    ],
    spots: SPOTS,
    status: overrides.status ?? "finalizing",
  });
  const id = envelope.id as string;
  storage.objects.set(`staging/${id}`, original);
  await prepare({envelopeId: id, storage});
  // Each signer's decision is sealed when it is accepted, before finalize ever runs.
  const {digest} = await acceptAll(id, {signer: createFixtureSigningPorts().ports.signer, storage});
  // The renderer is tested in its own suite; this world only needs its stored review pages.
  const jobs: {envelopeId: string; kind: string}[] = [];
  const signCalls: World["signCalls"] = [];
  const fixtureSigner = createFixtureSigningPorts().ports.signer;
  const signer = {
    sign: async (digest: string) => {
      const current = await SigningEnvelope.findById(id);
      signCalls.push({jobsSoFar: jobs.length, status: current?.status as string});
      if (overrides.signerFails) {
        throw new Error("signer unavailable");
      }
      return fixtureSigner.sign(digest);
    },
  };
  return {
    digest,
    id,
    jobs,
    original,
    ports: {
      jobs: {
        enqueue: async (job) => {
          jobs.push(job);
        },
      },
      signer,
      storage,
    },
    signCalls,
    storage,
  };
};

const renderFinal = async (
  pdf: Buffer
): Promise<{data: Buffer; height: number; width: number}[]> => {
  const library = await PDFiumLibrary.init();
  try {
    const document = await library.loadDocument(pdf);
    const pages: {data: Buffer; height: number; width: number}[] = [];
    for (let index = 0; index < document.getPageCount(); index++) {
      const rendered = await document.getPage(index).render({render: "bitmap", scale: 1});
      pages.push({
        data: Buffer.from(rendered.data.buffer, rendered.data.byteOffset, rendered.data.byteLength),
        height: rendered.height,
        width: rendered.width,
      });
    }
    document.destroy();
    return pages;
  } finally {
    library.destroy();
  }
};

// Bounding box of pixels that differ from the review page by more than render noise.
const diffBox = (
  finalPage: {data: Buffer; height: number; width: number},
  reviewPng: Buffer
): (Rect & {count: number}) | undefined => {
  const review = PNG.sync.read(reviewPng);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < finalPage.height; y++) {
    for (let x = 0; x < finalPage.width; x++) {
      const at = (y * finalPage.width + x) * 4;
      const differs = [0, 1, 2].some(
        (c) => Math.abs(finalPage.data[at + c] - review.data[at + c]) > 24
      );
      if (differs) {
        count++;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  }
  if (count === 0) {
    return undefined;
  }
  return {count, h: maxY - minY + 1, w: maxX - minX + 1, x: minX, y: minY};
};

const expectWithinOnePixel = (actual: Rect | undefined, expected: Rect): void => {
  expect(actual).toBeDefined();
  const box = actual as Rect;
  expect(Math.abs(box.x - expected.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(box.y - expected.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(box.w - expected.w)).toBeLessThanOrEqual(1);
  expect(Math.abs(box.h - expected.h)).toBeLessThanOrEqual(1);
};

const reviewPng = (world: World, page: number): Buffer =>
  world.storage.objects.get(`review/${world.id}/page-${page}.png`) as Buffer;

describe("finalize", () => {
  beforeEach(async () => {
    await setupDb();
    await SigningEnvelope.deleteMany({});
  });

  it("stamps each drawn mark on its frozen rectangle, y axis inverted, nothing else changes", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const finalPdf = world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer;
    expect(finalPdf).toBeDefined();
    const pages = await renderFinal(finalPdf);
    expect(pages.map(({width, height}) => ({height, width}))).toEqual(PAGE_SIZES);

    // Page 0 holds only the two drawn marks: their union is the whole diff.
    const page0 = diffBox(pages[0], reviewPng(world, 0)) as Rect;
    const s1 = rectOf("s1");
    const s2 = rectOf("s2");
    const union = {
      h: Math.max(s1.y + s1.h, s2.y + s2.h) - s1.y,
      w: Math.max(s1.x + s1.w, s2.x + s2.w) - s1.x,
      x: s1.x,
      y: s1.y,
    };
    expectWithinOnePixel(page0, union);
    // Top-left of the signature spot is near the top of the image, not the bottom.
    expect(page0.y).toBeLessThan(PAGE_SIZES[0].height / 4);

    // Inside a drawn rectangle the pixel is the approved mark's own color.
    const probe = (page: number, rect: Rect): number[] => {
      const x = Math.floor(rect.x + rect.w / 2);
      const y = Math.floor(rect.y + rect.h / 2);
      const at = (y * pages[page].width + x) * 4;
      return [pages[page].data[at], pages[page].data[at + 1], pages[page].data[at + 2]];
    };
    for (const [channel, value] of probe(0, s1).entries()) {
      expect(Math.abs(value - GREEN[channel])).toBeLessThanOrEqual(2);
    }
    for (const [channel, value] of probe(0, s2).entries()) {
      expect(Math.abs(value - GREEN[channel])).toBeLessThanOrEqual(2);
    }
  });

  it("leaves the background outside every mark identical to the review pixels", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const pages = await renderFinal(
      world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer
    );
    for (const [index, page] of pages.entries()) {
      const review = PNG.sync.read(reviewPng(world, index));
      const rects = SPOTS.filter((spot) => spot.page === index).map((spot) => rectOf(spot.id));
      for (let y = 0; y < page.height; y++) {
        for (let x = 0; x < page.width; x++) {
          const insideMark = rects.some(
            (r) => x >= r.x - 2 && x < r.x + r.w + 2 && y >= r.y - 2 && y < r.y + r.h + 2
          );
          if (insideMark) {
            continue;
          }
          const at = (y * page.width + x) * 4;
          for (const c of [0, 1, 2]) {
            expect(Math.abs(page.data[at + c] - review.data[at + c])).toBeLessThanOrEqual(2);
          }
        }
      }
    }
  });

  it("renders typed text and date values only inside their own rectangles on a non-square page", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const pages = await renderFinal(
      world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer
    );
    const diff = diffBox(pages[1], reviewPng(world, 1)) as Rect;
    const s3 = rectOf("s3");
    const s4 = rectOf("s4");
    const s5 = rectOf("s5");
    // Page 1's whole diff lies inside the union of its three spots, within one pixel.
    expect(diff.x).toBeGreaterThanOrEqual(Math.min(s3.x, s4.x, s5.x) - 1);
    expect(diff.y).toBeGreaterThanOrEqual(s4.y - 1);
    expect(diff.x + diff.w).toBeLessThanOrEqual(Math.max(s3.x + s3.w, s4.x + s4.w) + 1);
    expect(diff.y + diff.h).toBeLessThanOrEqual(s3.y + s3.h + 1);
    // The signature (drawn) alone sits at the bottom of the page.
    expect(diff.y + diff.h).toBeGreaterThanOrEqual(s3.y + s3.h - 1);

    // Text and date rectangles each contain ink; the gap between s4 and s5 does not.
    const inkIn = (rect: Rect): number => {
      const review = PNG.sync.read(reviewPng(world, 1));
      let count = 0;
      for (let y = Math.floor(rect.y); y < rect.y + rect.h; y++) {
        for (let x = Math.floor(rect.x); x < rect.x + rect.w; x++) {
          const at = (y * pages[1].width + x) * 4;
          if (Math.abs(pages[1].data[at] - review.data[at]) > 24) {
            count++;
          }
        }
      }
      return count;
    };
    expect(inkIn(s4)).toBeGreaterThan(0);
    expect(inkIn(s5)).toBeGreaterThan(0);
    expect(inkIn({h: s5.y - (s4.y + s4.h) - 2, w: s4.w, x: s4.x, y: s4.y + s4.h + 1})).toBe(0);
  });

  it("seals a manifest over the final PDF, then marks the envelope completed and announces it once", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const finalPdf = world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer;
    const manifest = JSON.parse(
      (world.storage.objects.get(`final/${world.id}/manifest.json`) as Buffer).toString("utf8")
    );
    expect(manifest.keyId).toBe("fixture-key-1");
    expect(manifest.frozenDigest).toBe(world.digest);
    expect(Object.values(manifest.artifacts)).toContain(sha256(finalPdf));
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("completed");
    expect(world.jobs).toEqual([{envelopeId: world.id, kind: "completed"}]);
  });

  it("seals one decision per signer and binds them into the manifest", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const read = (name: string): Buffer =>
      world.storage.objects.get(`final/${world.id}/${name}`) as Buffer;
    const decisions = JSON.parse(read("decisions.json").toString("utf8")) as {
      digest: string;
      fields: {spotId: string}[];
      frozenDigest: string;
      keyId: string;
      participantId: string;
      previousEventDigest: string;
      signature: string;
    }[];
    const manifest = JSON.parse(read("manifest.json").toString("utf8"));
    expect(decisions.map((d) => d.participantId).sort()).toEqual(["p1", "p2"]);
    expect(manifest.decisionDigests).toEqual(decisions.map((d) => d.digest));
    for (const decision of decisions) {
      expect(decision.keyId).toBe("fixture-key-1");
      expect(decision.signature).toBeTruthy();
      expect(decision.frozenDigest).toBe(world.digest);
      expect(decision.fields.map((f) => f.spotId).sort()).toEqual(
        SPOTS.filter((spot) => spot.participantId === decision.participantId)
          .map((spot) => spot.id)
          .sort()
      );
    }
    // Each decision names the audit head its signer acted after: the frozen record for the
    // first, then the event that accepted the decision before it.
    const events = (await SigningAuditEvent.find({envelopeId: world.id}).sort({seq: 1})).map(
      (entry) => entry.event
    );
    expect(decisions[0].previousEventDigest).toBe(world.digest);
    expect(events[0].decisionDigest).toBe(decisions[0].digest);
    expect(decisions[1].previousEventDigest).toBe(events[0].digest);
  });

  it("reuses the stored decisions when the manifest seal is retried", async () => {
    const world = await arrange();
    world.storage.failNextPutOf = `final/${world.id}/manifest.json`;
    await expect(finalize(world.id, world.ports)).rejects.toThrow();
    const first = world.storage.objects.get(`final/${world.id}/decisions.json`) as Buffer;
    await finalize(world.id, world.ports);
    expect(world.storage.objects.get(`final/${world.id}/decisions.json`)).toEqual(first);
    const manifest = JSON.parse(
      (world.storage.objects.get(`final/${world.id}/manifest.json`) as Buffer).toString("utf8")
    );
    expect(manifest.decisionDigests).toEqual(
      (JSON.parse(first.toString("utf8")) as {digest: string}[]).map((d) => d.digest)
    );
  });

  it("does not complete or announce before the seal exists", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    expect(world.signCalls.length).toBeGreaterThan(0);
    for (const call of world.signCalls) {
      expect(call.status).toBe("finalizing");
      expect(call.jobsSoFar).toBe(0);
    }
  });

  it("stays finalizing, without a completed job, when the signer fails, and succeeds on retry", async () => {
    const world = await arrange({signerFails: true});
    await expect(finalize(world.id, world.ports)).rejects.toThrow();
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("finalizing");
    expect(world.jobs).toEqual([]);
    expect(world.storage.objects.has(`final/${world.id}/manifest.json`)).toBe(false);

    const healthy = createFixtureSigningPorts().ports.signer;
    await finalize(world.id, {...world.ports, signer: healthy});
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("completed");
    expect(world.jobs).toEqual([{envelopeId: world.id, kind: "completed"}]);
  });

  it("retries after a crash following the final PDF upload without duplicating completion", async () => {
    const world = await arrange();
    world.storage.failNextPutOf = `final/${world.id}/manifest.json`;
    await expect(finalize(world.id, world.ports)).rejects.toThrow();
    expect(world.storage.objects.has(`final/${world.id}/final.pdf`)).toBe(true);
    const firstFinal = world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer;
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("finalizing");
    expect(world.jobs).toEqual([]);

    await finalize(world.id, world.ports);
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("completed");
    expect(world.jobs).toEqual([{envelopeId: world.id, kind: "completed"}]);
    // The published bytes are the ones uploaded before the crash, written exactly once.
    expect(sha256(world.storage.objects.get(`final/${world.id}/final.pdf`) as Buffer)).toBe(
      sha256(firstFinal)
    );
    expect(world.storage.putCounts.get(`final/${world.id}/final.pdf`)).toBe(1);
  });

  it("is idempotent once completed: a duplicate job writes and announces nothing more", async () => {
    const world = await arrange();
    await finalize(world.id, world.ports);
    const objectsBefore = world.storage.objects.size;
    await finalize(world.id, world.ports);
    expect(world.storage.objects.size).toBe(objectsBefore);
    expect(world.jobs).toHaveLength(1);
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("completed");
  });

  it("refuses an envelope that is not finalizing with 409 and writes nothing", async () => {
    const world = await arrange({status: "sent"});
    let thrown: unknown;
    try {
      await finalize(world.id, world.ports);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as {status?: number} | undefined)?.status).toBe(409);
    expect(world.storage.objects.has(`final/${world.id}/final.pdf`)).toBe(false);
    expect(world.jobs).toEqual([]);
  });

  it("does not complete when an approved mark is missing for an assigned spot", async () => {
    const world = await arrange({marks: marksFor().slice(1)});
    await expect(finalize(world.id, world.ports)).rejects.toThrow();
    expect((await SigningEnvelope.findById(world.id))?.status).toBe("finalizing");
    expect(world.jobs).toEqual([]);
    expect(world.storage.objects.has(`final/${world.id}/manifest.json`)).toBe(false);
  });
});
