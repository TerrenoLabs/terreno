import {createPublicKey, verify as cryptoVerify} from "node:crypto";

import {DateTime} from "luxon";
import {PNG} from "pngjs";
import {z} from "zod";

import type {EvidenceBundle, SigningEvidenceExport} from "../evidence/bundle";
import {canonicalJson, sha256Hex} from "../evidence/canonical";
import type {Seal, SealedDecision} from "../evidence/seal";

export type VerifyFailureReason =
  | "appearance-mismatch"
  | "artifact-missing"
  | "artifact-modified"
  | "artifact-swapped"
  | "certificate-forged"
  | "decision-chain-mismatch"
  | "decision-event-missing"
  | "decision-frozen-mismatch"
  | "decision-set-mismatch"
  | "duplicate-signer"
  | "duplicate-spot"
  | "event-modified"
  | "event-order"
  | "field-type-mismatch"
  | "final-pixels-mismatch"
  | "frozen-digest-mismatch"
  | "invalid-field-value"
  | "malformed-bundle"
  | "mark-value-mismatch"
  | "missing-signer"
  | "missing-spot"
  | "original-hash-mismatch"
  | "page-hash-mismatch"
  | "seal-invalid"
  | "unexpected-signer"
  | "unexpected-spot"
  | "untrusted-key";

export type VerifyResult = {ok: true} | {ok: false; reason: VerifyFailureReason};

/** Pinned public keys (PEM) by key id. */
export type TrustedKeys = Record<string, string>;

const MAX_TEXT_LENGTH = 120;
const DATE_FORMAT = "yyyy-MM-dd";

const frozenSchema = z.object({
  disclosure: z.object({text: z.string(), version: z.string()}).optional(),
  originalSha256: z.string().optional(),
  pageHashes: z.array(z.string()),
  participants: z.array(z.object({id: z.string()})),
  spots: z.array(
    z.object({
      h: z.number(),
      id: z.string(),
      page: z.number().int().min(0),
      participantId: z.string(),
      type: z.enum(["signature", "date", "initials", "text"]),
      w: z.number(),
      x: z.number(),
      y: z.number(),
    })
  ),
});
type Frozen = z.infer<typeof frozenSchema>;
type FrozenSpot = Frozen["spots"][number];

class Failure extends Error {
  reason: VerifyFailureReason;
  constructor(reason: VerifyFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

const fail = (reason: VerifyFailureReason): never => {
  throw new Failure(reason);
};

const verifySeal = (object: Seal, trustedKeys: TrustedKeys): void => {
  const {digest, keyId, signature, ...payload} = object as Seal & Record<string, unknown>;
  if (sha256Hex(canonicalJson(payload)) !== digest) {
    fail("seal-invalid");
  }
  const pem = Object.hasOwn(trustedKeys, keyId) ? trustedKeys[keyId] : undefined;
  if (!pem) {
    throw new Failure("untrusted-key");
  }
  let isValid = false;
  try {
    isValid = cryptoVerify(
      null,
      Buffer.from(digest),
      createPublicKey(pem),
      Buffer.from(signature, "base64")
    );
  } catch {
    isValid = false;
  }
  if (!isValid) {
    fail("seal-invalid");
  }
};

const verifyEvents = (bundle: EvidenceBundle): void => {
  const {events, manifest} = bundle;
  if (!events.length) {
    fail("event-order");
  }
  events.forEach((event, index) => {
    const previous = index ? events[index - 1].digest : null;
    if (event.seq !== index + 1 || event.previousDigest !== previous) {
      fail("event-order");
    }
    const {digest, ...rest} = event;
    if (sha256Hex(canonicalJson(rest)) !== digest) {
      fail("event-modified");
    }
  });
  if (events[events.length - 1].digest !== manifest.eventHead) {
    fail("event-order");
  }
  for (const decision of bundle.decisions) {
    const hasEvent = events.some(
      (event) => event.type === "decision-accepted" && event.decisionDigest === decision.digest
    );
    if (!hasEvent) {
      fail("decision-event-missing");
    }
    // The decision names the audit head its signer acted after: an event before its own
    // acceptance, or the frozen record when the trail starts with it.
    const acceptedSeq = events.find((event) => event.decisionDigest === decision.digest)
      ?.seq as number;
    const isChained =
      decision.previousEventDigest === manifest.frozenDigest ||
      events.some(
        (event) =>
          event.digest === decision.previousEventDigest && (event.seq as number) < acceptedSeq
      );
    if (!isChained) {
      fail("decision-chain-mismatch");
    }
  }
};

const artifactBytes = (bundle: EvidenceBundle, frozen: Frozen): Map<string, Buffer | string> => {
  const bytes = new Map<string, Buffer | string>([
    ["certificate", bundle.certificate],
    ["final", bundle.final],
    ["original", bundle.original],
    ["review", bundle.review],
  ]);
  frozen.pageHashes.forEach((_hash, index) => {
    bytes.set(`reviewPage:${index}`, bundle.reviewPages[index]);
    bytes.set(`finalPage:${index}`, bundle.finalPages[index]);
  });
  for (const spot of frozen.spots) {
    bytes.set(`mark:${spot.id}`, bundle.marks[spot.id]);
  }
  return bytes;
};

const verifyArtifacts = (bundle: EvidenceBundle, frozen: Frozen): void => {
  const expected = bundle.manifest.artifacts;
  const bytes = artifactBytes(bundle, frozen);
  const expectedDigests = new Set(Object.values(expected));
  for (const [name, content] of bytes) {
    const digest = Object.hasOwn(expected, name) ? expected[name] : undefined;
    if (!digest || content === undefined) {
      fail("artifact-missing");
    }
    if (sha256Hex(content as Buffer | string) === digest) {
      continue;
    }
    if (name === "certificate") {
      fail("certificate-forged");
    }
    const isSwapped = expectedDigests.has(sha256Hex(content as Buffer | string));
    fail(isSwapped ? "artifact-swapped" : "artifact-modified");
  }
};

const verifyFieldValue = (type: FrozenSpot["type"], value: unknown): void => {
  if (typeof value !== "string" || !value.length) {
    fail("invalid-field-value");
  }
  const text = value as string;
  if (type === "date") {
    if (!DateTime.fromFormat(text, DATE_FORMAT).isValid) {
      fail("invalid-field-value");
    }
    return;
  }
  if (text.length > MAX_TEXT_LENGTH) {
    fail("invalid-field-value");
  }
};

const verifyParticipants = (bundle: EvidenceBundle, frozen: Frozen): void => {
  const participantIds = new Set(frozen.participants.map((participant) => participant.id));
  const spotsById = new Map(frozen.spots.map((spot) => [spot.id, spot]));
  const seenSigners = new Set<string>();
  for (const decision of bundle.decisions) {
    if (!participantIds.has(decision.participantId)) {
      fail("unexpected-signer");
    }
    if (seenSigners.has(decision.participantId)) {
      fail("duplicate-signer");
    }
    seenSigners.add(decision.participantId);

    const seenSpots = new Set<string>();
    for (const field of decision.fields) {
      if (seenSpots.has(field.spotId)) {
        fail("duplicate-spot");
      }
      seenSpots.add(field.spotId);
      const spot = spotsById.get(field.spotId);
      if (!spot || spot.participantId !== decision.participantId) {
        fail("unexpected-spot");
      }
      if (spot?.type !== field.type) {
        fail("field-type-mismatch");
      }
      verifyFieldValue(field.type, field.value);
      if (field.markSha256 !== sha256Hex(field.value as string)) {
        fail("mark-value-mismatch");
      }
      const mark = bundle.marks[field.spotId];
      if (!mark || sha256Hex(mark) !== field.appearanceSha256) {
        fail("appearance-mismatch");
      }
    }
    for (const spot of frozen.spots) {
      if (spot.participantId === decision.participantId && !seenSpots.has(spot.id)) {
        fail("missing-spot");
      }
    }
  }
  for (const id of participantIds) {
    if (!seenSigners.has(id)) {
      fail("missing-signer");
    }
  }
};

// Composites with straight source-over blending, clipped to the page.
const compositeMark = (page: PNG, spot: FrozenSpot, mark: PNG): void => {
  const originX = Math.round(spot.x * page.width);
  const originY = Math.round(spot.y * page.height);
  for (let row = 0; row < mark.height; row++) {
    for (let col = 0; col < mark.width; col++) {
      const x = originX + col;
      const y = originY + row;
      if (x < 0 || y < 0 || x >= page.width || y >= page.height) {
        continue;
      }
      const from = (row * mark.width + col) * 4;
      const alpha = mark.data[from + 3];
      if (alpha === 0) {
        continue;
      }
      const to = (y * page.width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        page.data[to + channel] =
          alpha === 255
            ? mark.data[from + channel]
            : Math.round(
                (mark.data[from + channel] * alpha + page.data[to + channel] * (255 - alpha)) / 255
              );
      }
      page.data[to + 3] = 255;
    }
  }
};

const verifyPixels = (bundle: EvidenceBundle, frozen: Frozen): void => {
  frozen.pageHashes.forEach((_hash, index) => {
    const expected = PNG.sync.read(bundle.reviewPages[index]);
    for (const spot of frozen.spots.filter((candidate) => candidate.page === index)) {
      compositeMark(expected, spot, PNG.sync.read(bundle.marks[spot.id]));
    }
    const actual = PNG.sync.read(bundle.finalPages[index]);
    const isSame =
      actual.width === expected.width &&
      actual.height === expected.height &&
      Buffer.compare(actual.data, expected.data) === 0;
    if (!isSame) {
      fail("final-pixels-mismatch");
    }
  });
};

const run = (bundle: EvidenceBundle, trustedKeys: TrustedKeys): void => {
  const {manifest} = bundle;
  verifySeal(manifest, trustedKeys);
  if (sha256Hex(bundle.frozenCanonical) !== manifest.frozenDigest) {
    fail("frozen-digest-mismatch");
  }
  const decisionDigests = bundle.decisions.map((decision: SealedDecision) => decision.digest);
  if (canonicalJson(decisionDigests) !== canonicalJson(manifest.decisionDigests)) {
    fail("decision-set-mismatch");
  }
  for (const decision of bundle.decisions) {
    verifySeal(decision, trustedKeys);
    if (decision.frozenDigest !== manifest.frozenDigest) {
      fail("decision-frozen-mismatch");
    }
  }
  const frozen = frozenSchema.parse(JSON.parse(bundle.frozenCanonical));
  frozen.pageHashes.forEach((hash, index) => {
    if (!bundle.reviewPages[index] || sha256Hex(bundle.reviewPages[index]) !== hash) {
      fail("page-hash-mismatch");
    }
  });
  // The frozen record names the original it was made from and the disclosure every signer saw.
  // Every decision already seals the frozen digest; one that also names a version must agree.
  if (frozen.originalSha256 && frozen.originalSha256 !== manifest.artifacts.original) {
    fail("original-hash-mismatch");
  }
  for (const decision of bundle.decisions) {
    const isSameDisclosure =
      decision.disclosureVersion === undefined ||
      decision.disclosureVersion === frozen.disclosure?.version;
    if (!isSameDisclosure) {
      fail("decision-frozen-mismatch");
    }
  }
  verifyEvents(bundle);
  verifyArtifacts(bundle, frozen);
  verifyParticipants(bundle, frozen);
  verifyPixels(bundle, frozen);
};

/**
 * Offline verification from the bundle and pinned public keys alone. Never throws: any
 * malformed input is reported as a failure.
 */
export const verify = async (
  bundle: EvidenceBundle,
  trustedKeys: TrustedKeys
): Promise<VerifyResult> => {
  try {
    run(bundle, trustedKeys);
    return {ok: true};
  } catch (error) {
    if (error instanceof Failure) {
      return {ok: false, reason: error.reason};
    }
    return {ok: false, reason: "malformed-bundle"};
  }
};

const decode = (value: string): Buffer => Buffer.from(value, "base64");

/** Decodes the owner's evidence export (JSON with base64 binaries) into a bundle. */
const bundleFromExport = (exported: SigningEvidenceExport): EvidenceBundle => ({
  certificate: exported.certificate,
  decisions: exported.decisions,
  events: exported.events,
  final: decode(exported.final),
  finalPages: exported.finalPages.map(decode),
  frozenCanonical: exported.frozenCanonical,
  manifest: exported.manifest,
  marks: Object.fromEntries(
    Object.entries(exported.marks).map(([spotId, png]) => [spotId, decode(png)])
  ),
  original: decode(exported.original),
  review: decode(exported.review),
  reviewPages: exported.reviewPages.map(decode),
});

/**
 * Verifies the file an owner downloaded with `retrieve {kind: "evidence"}`. Like `verify`, it
 * needs only the export and the pinned keys, and reports any malformed input as a failure.
 */
export const verifyExport = async (
  exported: SigningEvidenceExport,
  trustedKeys: TrustedKeys
): Promise<VerifyResult> => {
  let bundle: EvidenceBundle;
  try {
    bundle = bundleFromExport(exported);
  } catch {
    return {ok: false, reason: "malformed-bundle"};
  }
  return verify(bundle, trustedKeys);
};
