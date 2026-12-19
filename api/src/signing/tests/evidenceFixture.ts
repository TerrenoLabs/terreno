import {createHash, sign as cryptoSign, generateKeyPairSync, type KeyObject} from "node:crypto";
import {PNG} from "pngjs";

import type {SigningSignerPort} from "../contracts";
import {sealDecision, sealManifest} from "../evidence/seal";

/*
 * Contract the evidence tests pin (T7 brief supplies names only; shapes are fixed here):
 *
 * - Digests are lowercase hex SHA-256. A sealed object's `digest` is the digest of the RFC 8785
 *   canonical JSON of the object without `digest`, `keyId` and `signature`.
 * - The signer port signs the digest: signature = base64 ed25519 over the UTF-8 bytes of the hex
 *   digest. `verify` checks it with the PEM public key registered under `keyId`.
 * - An event's digest is the digest of its canonical JSON without `digest`.
 */

export const sha256 = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

// Independent RFC 8785 subset: sorted keys, no whitespace, integers and strings only.
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const PAGE_WIDTH = 100;
export const PAGE_HEIGHT = 80;

export interface FixtureSpot {
  h: number;
  id: string;
  label: string;
  page: number;
  participantId: string;
  type: "signature" | "date" | "initials" | "text";
  w: number;
  x: number;
  y: number;
}

export const SPOTS: FixtureSpot[] = [
  {
    h: 0.25,
    id: "s1",
    label: "Sign",
    page: 0,
    participantId: "p1",
    type: "signature",
    w: 0.4,
    x: 0.1,
    y: 0.2,
  },
  {
    h: 0.1,
    id: "s2",
    label: "Date",
    page: 0,
    participantId: "p1",
    type: "date",
    w: 0.3,
    x: 0.1,
    y: 0.5,
  },
  {
    h: 0.1,
    id: "s3",
    label: "Initials",
    page: 0,
    participantId: "p2",
    type: "initials",
    w: 0.2,
    x: 0.6,
    y: 0.2,
  },
  {
    h: 0.15,
    id: "s4",
    label: "Title",
    page: 0,
    participantId: "p2",
    type: "text",
    w: 0.3,
    x: 0.6,
    y: 0.5,
  },
];

export const VALUES: Record<string, string> = {
  s1: "Ada Lovelace",
  s2: "2026-12-18",
  s3: "BB",
  s4: "Director",
};

export const rectPixels = (spot: FixtureSpot): {h: number; w: number; x: number; y: number} => ({
  h: Math.round(spot.h * PAGE_HEIGHT),
  w: Math.round(spot.w * PAGE_WIDTH),
  x: Math.round(spot.x * PAGE_WIDTH),
  y: Math.round(spot.y * PAGE_HEIGHT),
});

const makeMark = (spot: FixtureSpot, index: number): Buffer => {
  const {w, h} = rectPixels(spot);
  const png = new PNG({height: h, width: w});
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const at = (row * w + col) * 4;
      const ink = (row + col) % 3 === 0;
      png.data[at] = 20 * (index + 1);
      png.data[at + 1] = 10;
      png.data[at + 2] = 200;
      png.data[at + 3] = ink ? 255 : 0;
    }
  }
  return PNG.sync.write(png);
};

const makeReviewPage = (): PNG => {
  const png = new PNG({height: PAGE_HEIGHT, width: PAGE_WIDTH});
  png.data.fill(255);
  return png;
};

export const compositeMark = (page: PNG, spot: FixtureSpot, mark: Buffer, offsetX = 0): void => {
  const decoded = PNG.sync.read(mark);
  const {x, y} = rectPixels(spot);
  for (let row = 0; row < decoded.height; row++) {
    for (let col = 0; col < decoded.width; col++) {
      const from = (row * decoded.width + col) * 4;
      if (decoded.data[from + 3] !== 255) {
        continue;
      }
      const to = ((y + row) * page.width + x + col + offsetX) * 4;
      page.data[to] = decoded.data[from];
      page.data[to + 1] = decoded.data[from + 1];
      page.data[to + 2] = decoded.data[from + 2];
      page.data[to + 3] = 255;
    }
  }
};

export interface FixtureKeys {
  /** keyId -> PEM public key */
  publicKeys: Record<string, string>;
  signerFor: (keyId: string) => SigningSignerPort;
}

export const createKeys = (keyIds: string[]): FixtureKeys => {
  const privateKeys: Record<string, KeyObject> = {};
  const publicKeys: Record<string, string> = {};
  for (const keyId of keyIds) {
    const pair = generateKeyPairSync("ed25519");
    privateKeys[keyId] = pair.privateKey;
    publicKeys[keyId] = pair.publicKey.export({format: "pem", type: "spki"}).toString();
  }
  return {
    publicKeys,
    signerFor: (keyId) => ({
      sign: async (digest: string): Promise<{keyId: string; signature: string}> => ({
        keyId,
        signature: cryptoSign(null, Buffer.from(digest), privateKeys[keyId]).toString("base64"),
      }),
    }),
  };
};

export interface FixtureField {
  appearanceSha256: string;
  markSha256: string;
  spotId: string;
  type: FixtureSpot["type"];
  value: string;
}

export interface BuildOptions {
  /** Edit what each participant's decision carries before it is sealed. */
  fieldsFor?: (participantId: string, fields: FixtureField[]) => FixtureField[];
  /** Mutate the final page after the honest compositing, before hashing and sealing. */
  finalPage?: (page: PNG) => void;
  /** Frozen page hashes to write into the frozen record instead of the real review hashes. */
  frozenPageHashes?: string[];
  /** Frozen record the bundle and the manifest bind, while decisions seal the honest digest. */
  manifestFrozen?: (frozen: Record<string, unknown>) => Record<string, unknown>;
  /** Participants that get an accepted decision. */
  signParticipants?: string[];
  /** Spots left out of the final composite. */
  skipComposite?: string[];
}

export const buildEvidence = async (options: BuildOptions = {}) => {
  const keys = createKeys(["key-2026-a", "key-2026-b"]);
  const decisionSigner = keys.signerFor("key-2026-a");
  const manifestSigner = keys.signerFor("key-2026-b");

  const review = makeReviewPage();
  const reviewPng = PNG.sync.write(review);
  const marks: Record<string, Buffer> = {};
  SPOTS.forEach((spot, index) => {
    marks[spot.id] = makeMark(spot, index);
  });

  const frozenValue: Record<string, unknown> = {
    basePdfSha256: sha256("original-pdf"),
    disclosure: {text: "You agree to sign electronically.", version: "d1"},
    envelopeId: "env-1",
    pageHashes: options.frozenPageHashes ?? [sha256(reviewPng)],
    participants: [
      {email: "ada@example.com", id: "p1", name: "Ada"},
      {email: "bo@example.com", id: "p2", name: "Bo"},
    ],
    spots: SPOTS,
  };
  const honestFrozenDigest = sha256(canonical(frozenValue));
  const bundleFrozen = options.manifestFrozen ? options.manifestFrozen(frozenValue) : frozenValue;
  const bundleFrozenCanonical = canonical(bundleFrozen);

  const eventDigest = (event: Record<string, unknown>): string => sha256(canonical(event));
  const events: Record<string, unknown>[] = [];
  const pushEvent = (event: Record<string, unknown>): Record<string, unknown> => {
    const previousDigest = events.length ? (events[events.length - 1].digest as string) : null;
    const base = {...event, previousDigest, seq: events.length + 1};
    const full = {...base, digest: eventDigest(base)};
    events.push(full);
    return full;
  };
  pushEvent({
    actor: "sender",
    at: "2026-12-18T10:00:00Z",
    ip: "203.0.113.9",
    requestId: "r0",
    type: "envelope-sent",
    userAgent: "UA-sender",
  });

  const decisions: Awaited<ReturnType<typeof sealDecision>>[] = [];
  const signParticipants = options.signParticipants ?? ["p1", "p2"];
  for (const [n, participantId] of signParticipants.entries()) {
    const defaults: FixtureField[] = SPOTS.filter(
      (spot) => spot.participantId === participantId
    ).map((spot) => ({
      appearanceSha256: sha256(marks[spot.id]),
      markSha256: sha256(VALUES[spot.id]),
      spotId: spot.id,
      type: spot.type,
      value: VALUES[spot.id],
    }));
    const fields = options.fieldsFor ? options.fieldsFor(participantId, defaults) : defaults;
    const previous = events[events.length - 1].digest as string;
    const decision = await sealDecision({
      acceptedAt: `2026-12-18T10:0${n + 1}:00Z`,
      fields,
      frozenDigest: honestFrozenDigest,
      participantId,
      previousEventDigest: previous,
      requestId: `req-${participantId}`,
      signer: decisionSigner,
    });
    decisions.push(decision);
    pushEvent({
      actor: participantId,
      at: `2026-12-18T10:0${n + 1}:00Z`,
      decisionDigest: decision.digest,
      ip: `198.51.100.${n + 1}`,
      participantId,
      requestId: `req-${participantId}`,
      type: "decision-accepted",
      userAgent: `UA-${participantId}`,
    });
  }
  pushEvent({actor: "system", at: "2026-12-18T10:05:00Z", requestId: "r9", type: "completed"});

  const finalPage = makeReviewPage();
  for (const spot of SPOTS) {
    if (!options.skipComposite?.includes(spot.id)) {
      compositeMark(finalPage, spot, marks[spot.id]);
    }
  }
  options.finalPage?.(finalPage);
  const finalPng = PNG.sync.write(finalPage);

  const certificate = "Certificate of completion for env-1";
  const original = Buffer.from("original-pdf");
  const reviewPdf = Buffer.from("review-pdf");
  const finalPdf = Buffer.from("final-pdf");
  const artifacts: Record<string, string> = {
    certificate: sha256(certificate),
    final: sha256(finalPdf),
    "finalPage:0": sha256(finalPng),
    original: sha256(original),
    review: sha256(reviewPdf),
    "reviewPage:0": sha256(reviewPng),
  };
  for (const spot of SPOTS) {
    artifacts[`mark:${spot.id}`] = sha256(marks[spot.id]);
  }
  const manifest = await sealManifest({
    artifacts,
    completedAt: "2026-12-18T10:05:00Z",
    decisions,
    eventHead: events[events.length - 1].digest as string,
    frozenDigest: sha256(bundleFrozenCanonical),
    signer: manifestSigner,
  });

  const bundle = {
    certificate,
    decisions,
    events,
    final: finalPdf,
    finalPages: [finalPng],
    frozenCanonical: bundleFrozenCanonical,
    manifest,
    marks,
    original,
    review: reviewPdf,
    reviewPages: [reviewPng],
  };
  return {bundle, keys, trustedKeys: keys.publicKeys};
};

export type EvidenceBundle = Awaited<ReturnType<typeof buildEvidence>>["bundle"];
