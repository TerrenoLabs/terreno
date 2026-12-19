/**
 * Participant decisions on a sent envelope. Every state change is one conditional update so
 * racing signers, declines, voids and deadlines produce exactly one valid ordering.
 */
import {createHash, timingSafeEqual} from "node:crypto";
import {DateTime} from "luxon";
import {APIError} from "../errors";
import type {SigningEnvelopeDocument, SigningMark, SigningSpot} from "../types/models/signingTypes";
import {sealAcceptance} from "./completion/finalize";
import type {SigningJobsPort, SigningSignerPort, SigningStoragePort} from "./contracts";
import {
  appendAuditEvent,
  auditHead,
  type SigningAuditContext,
  SigningAuditEvent,
} from "./evidence/audit";
import {envelopeDigest} from "./evidence/frozen";
import type {SealedDecision} from "./evidence/seal";
import {SigningEnvelope} from "./signingEnvelope";

const MAX_PNG_BYTES = 5 * 1024 * 1024;
const MAX_PNG_DIMENSION = 4000;
const MAX_TYPED_LENGTH = 80;
const MAX_TEXT_LENGTH = 120;
export const DEFAULT_DEADLINE_DAYS = 30;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let jobsPort: SigningJobsPort | undefined;

/** The plugin binds its jobs port so domain functions can queue finalization. */
export const bindDecisionJobs = (jobs: SigningJobsPort): void => {
  jobsPort = jobs;
};

let evidencePorts: {signer: SigningSignerPort; storage: SigningStoragePort} | undefined;

/**
 * The plugin binds its signer and storage so every decision is sealed when it is accepted.
 * Without them `sign` still records the marks, but such an envelope can never be completed.
 */
export const bindDecisionEvidence = (
  ports: {signer: SigningSignerPort; storage: SigningStoragePort} | undefined
): void => {
  evidencePorts = ports;
};

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

const hashesMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const conflict = (title: string, code?: string): APIError =>
  new APIError({code, status: 409, title});
const invalid = (title: string): APIError => new APIError({status: 422, title});

const loadEnvelope = async (envelopeId: string): Promise<SigningEnvelopeDocument> => {
  const isObjectId = /^[0-9a-f]{24}$/i.test(envelopeId);
  const doc = isObjectId ? await SigningEnvelope.findOneOrNone({_id: envelopeId}) : null;
  if (!doc) {
    throw new APIError({status: 404, title: "Envelope not found"});
  }
  return doc;
};

const assignmentsFor = (doc: SigningEnvelopeDocument, participantId: string): SigningSpot[] =>
  doc.spots.filter((spot) => spot.participantId === participantId);

const previewDigestFor = (doc: SigningEnvelopeDocument, participantId: string): string =>
  sha256(
    JSON.stringify({
      assignments: assignmentsFor(doc, participantId),
      digest: envelopeDigest(doc),
      pages: doc.pages,
      participantId,
    })
  );

export const review = async ({
  envelopeId,
  participantId,
}: {
  envelopeId: string;
  participantId: string;
}): Promise<{
  assignments: SigningSpot[];
  digest: string;
  /** The disclosure the signer must accept, exactly as frozen at send. */
  disclosure?: {text: string; version: string};
  expiresAt?: string;
  /** The statement of intent the signer confirms, exactly as frozen at send. */
  intent?: string;
  originalSha256?: string;
  pages: SigningEnvelopeDocument["pages"];
  previewDigest: string;
}> => {
  const doc = await loadEnvelope(envelopeId);
  if (!doc.participants.some((p) => p.id === participantId)) {
    throw new APIError({status: 404, title: "Participant not found"});
  }
  return {
    assignments: assignmentsFor(doc, participantId),
    digest: envelopeDigest(doc),
    disclosure: doc.disclosure
      ? {text: doc.disclosure.text, version: doc.disclosure.version}
      : undefined,
    expiresAt:
      doc.disclosure && doc.expiresAt
        ? (DateTime.fromJSDate(doc.expiresAt).toUTC().toISO() ?? undefined)
        : undefined,
    intent: doc.disclosure?.intent,
    originalSha256: doc.originalSha256,
    pages: doc.pages,
    previewDigest: previewDigestFor(doc, participantId),
  };
};

interface FieldInput {
  id: string;
  mark: {kind: string; png?: string; text?: string};
}

export interface SignInput {
  acceptedDisclosure: boolean;
  /** Who is signing and from where; recorded on the audit events, never in the seal. */
  audit?: SigningAuditContext;
  digest: string;
  envelopeId: string;
  fields: FieldInput[];
  intent: boolean;
  participantId: string;
  previewDigest: string;
  requestId: string;
}

const validatePng = (png: string | undefined): void => {
  if (!png || png.length > Math.ceil((MAX_PNG_BYTES * 4) / 3) + 4) {
    throw invalid("Drawn mark is missing or too large");
  }
  const bytes = Buffer.from(png, "base64");
  const isPng =
    bytes.length >= 33 &&
    bytes.length <= MAX_PNG_BYTES &&
    bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.subarray(12, 16).toString("latin1") === "IHDR";
  if (!isPng) {
    throw invalid("Drawn mark is not a valid PNG");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    throw invalid("Drawn mark has unsupported dimensions");
  }
};

const hasControlChars = (text: string): boolean => {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
};

// Pinned page and font used to judge typed text against the spot rectangle: Helvetica metrics
// approximated per glyph class on a US Letter page, sized to the spot height.
const PINNED_PAGE_WIDTH_PT = 612;
const PINNED_PAGE_HEIGHT_PT = 792;
const NARROW_GLYPHS = new Set("iljtfI.,:;'!|() ");
const WIDE_GLYPHS = new Set("mwMW@%");

const glyphWidthEm = (char: string): number => {
  if (WIDE_GLYPHS.has(char)) {
    return 0.9;
  }
  if (NARROW_GLYPHS.has(char)) {
    return 0.3;
  }
  return char >= "A" && char <= "Z" ? 0.7 : 0.56;
};

const textFitsSpot = (spot: SigningSpot, text: string): boolean => {
  const heightPt = spot.h * PINNED_PAGE_HEIGHT_PT;
  const fontSize = Math.min(24, heightPt * 0.6);
  const widthEm = [...text].reduce((sum, char) => sum + glyphWidthEm(char), 0);
  return widthEm * fontSize <= spot.w * PINNED_PAGE_WIDTH_PT;
};

const validateMark = (spot: SigningSpot, mark: FieldInput["mark"]): void => {
  if (spot.type === "signature" || spot.type === "initials") {
    if (mark.kind === "drawn") {
      validatePng(mark.png);
      return;
    }
    const text = mark.text?.trim() ?? "";
    const limit = spot.type === "initials" ? 10 : MAX_TYPED_LENGTH;
    if (mark.kind !== "typed" || !text || text.length > limit || hasControlChars(text)) {
      throw invalid("Typed mark must be a short, non-empty name");
    }
    if (!textFitsSpot(spot, text)) {
      throw invalid("Typed mark does not fit the signature spot");
    }
    return;
  }
  const text = mark.text?.trim() ?? "";
  if (mark.kind !== "value" || !text || hasControlChars(text)) {
    throw invalid("Field needs a value");
  }
  if (spot.type === "date") {
    const parsed = DateTime.fromFormat(text, "yyyy-MM-dd", {zone: "utc"});
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !parsed.isValid) {
      throw invalid("Date is not a real calendar date");
    }
    return;
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw invalid("Text is too long");
  }
};

const requestHash = (input: SignInput): string =>
  sha256(JSON.stringify({fields: [...input.fields].sort((a, b) => a.id.localeCompare(b.id))}));

const decisionResult = (
  doc: SigningEnvelopeDocument,
  participantId: string
): {participantId: string; signedAt: string | null} => {
  const participant = doc.participants.find((p) => p.id === participantId);
  return {
    participantId,
    signedAt: participant?.signedAt
      ? (DateTime.fromJSDate(participant.signedAt).toUTC().toISO() ?? null)
      : null,
  };
};

const priorDecision = (
  doc: SigningEnvelopeDocument,
  input: SignInput
): {participantId: string; signedAt: string | null} | undefined => {
  const participant = doc.participants.find((p) => p.id === input.participantId);
  if (!participant?.signedAt) {
    return undefined;
  }
  const record = participant as unknown as {requestHash?: string; requestId?: string};
  if (record.requestId === input.requestId && record.requestHash === requestHash(input)) {
    return decisionResult(doc, input.participantId);
  }
  throw conflict("Already signed", "already-signed");
};

const assertOpen = (doc: SigningEnvelopeDocument, now: DateTime): void => {
  if (doc.status !== "sent") {
    throw conflict("Envelope is not open for signing");
  }
  const expiresAt = (doc as unknown as {expiresAt?: Date}).expiresAt;
  if (expiresAt && DateTime.fromJSDate(expiresAt) <= now) {
    throw conflict("Signing deadline has passed", "expired");
  }
};

/**
 * Chains the events of one accepted decision: the disclosure, the intent, then the decision with
 * the digest of every mark. A replay after a crash adds them when they are missing, never twice.
 */
const recordAcceptance = async (
  doc: SigningEnvelopeDocument,
  participantId: string,
  context: SigningAuditContext | undefined
): Promise<void> => {
  const participant = doc.participants.find((p) => p.id === participantId);
  const decision = participant?.decision as SealedDecision | undefined;
  if (!participant || !decision) {
    return;
  }
  const isRecorded = await SigningAuditEvent.exists({
    envelopeId: doc.id,
    "event.decisionDigest": decision.digest,
    "event.type": "decision-accepted",
  });
  if (isRecorded) {
    return;
  }
  const base = {
    ...context,
    actor: participantId,
    envelopeId: doc.id,
    participantId,
    revision: doc.revision,
    signingRequestId: decision.requestId,
    verified: {address: participant.email, method: "email-code"},
  };
  await appendAuditEvent({
    ...base,
    disclosureVersion: doc.disclosure?.version,
    type: "disclosure-accepted",
  });
  await appendAuditEvent({...base, type: "intent-accepted"});
  await appendAuditEvent({
    ...base,
    acceptedAt: decision.acceptedAt,
    decisionDigest: decision.digest,
    fields: decision.fields.map(({markSha256, spotId, type}) => ({markSha256, spotId, type})),
    type: "decision-accepted",
  });
};

export const sign = async (
  input: SignInput
): Promise<{participantId: string; signedAt: string | null}> => {
  const doc = await loadEnvelope(input.envelopeId);
  const participant = doc.participants.find((p) => p.id === input.participantId);
  if (!participant) {
    throw new APIError({status: 404, title: "Participant not found"});
  }
  const prior = priorDecision(doc, input);
  if (prior) {
    await recordAcceptance(doc, participant.id, input.audit);
    return prior;
  }
  const now = DateTime.utc();
  assertOpen(doc, now);
  if (!hashesMatch(input.digest, envelopeDigest(doc))) {
    throw conflict("Document changed", "stale-digest");
  }
  if (typeof input.previewDigest !== "string" || !input.previewDigest) {
    throw invalid("Review the document before signing");
  }
  if (!hashesMatch(input.previewDigest, previewDigestFor(doc, participant.id))) {
    throw conflict("Preview changed", "stale-preview");
  }
  if (input.acceptedDisclosure !== true || input.intent !== true) {
    throw invalid("Disclosure acceptance and intent to sign are required");
  }
  const assigned = assignmentsFor(doc, participant.id);
  const submittedIds = input.fields.map((field) => field.id);
  const assignedIds = assigned.map((spot) => spot.id);
  const isExact =
    new Set(submittedIds).size === submittedIds.length &&
    submittedIds.length === assignedIds.length &&
    assignedIds.every((id) => submittedIds.includes(id));
  if (!isExact) {
    throw invalid("Fields do not match the assigned spots");
  }
  for (const field of input.fields) {
    const spot = assigned.find((candidate) => candidate.id === field.id);
    if (spot) {
      validateMark(spot, field.mark);
    }
  }

  const marks: SigningMark[] = input.fields.map((field) => ({id: field.id, mark: field.mark}));
  // One pipeline update records the marks and, when it leaves no participant unsigned, flips
  // the envelope to finalizing in the same write. The flip is decided from the stored
  // participants, not from an earlier read, so racing final signers cannot leave a fully
  // signed envelope open for a void, decline or expiry to close. Signer-supplied values go
  // through $literal so a leading "$" is never read as a field path.
  const signedAt = now.toJSDate();
  // Sealed now, from what this signer approved and the audit head they signed after, and stored
  // in the same write as the marks: a decision exists only together with its seal.
  const decision = evidencePorts
    ? await sealAcceptance({
        acceptedAt: now.toISO(),
        doc,
        marks,
        participantId: participant.id,
        previousEventDigest: (await auditHead(doc.id)) ?? envelopeDigest(doc),
        requestId: input.requestId,
        ...evidencePorts,
      })
    : undefined;
  const updated = await SigningEnvelope.findOneAndUpdate(
    {
      _id: doc._id,
      $or: [{expiresAt: {$exists: false}}, {expiresAt: {$gt: signedAt}}],
      participants: {$elemMatch: {id: participant.id, signedAt: null}},
      status: "sent",
    },
    [
      {
        $set: {
          marks: {$concatArrays: [{$ifNull: ["$marks", []]}, {$literal: marks}]},
          participants: {
            $map: {
              as: "p",
              in: {
                $cond: [
                  {$eq: ["$$p.id", {$literal: participant.id}]},
                  {
                    $mergeObjects: [
                      "$$p",
                      {
                        ...(decision ? {decision: {$literal: decision}} : {}),
                        requestHash: {$literal: requestHash(input)},
                        requestId: {$literal: input.requestId},
                        signedAt,
                      },
                    ],
                  },
                  "$$p",
                ],
              },
              input: "$participants",
            },
          },
          updated: signedAt,
        },
      },
      {
        $set: {
          _isFullySigned: {
            $allElementsTrue: [
              {
                $map: {
                  as: "p",
                  in: {$ne: [{$ifNull: ["$$p.signedAt", null]}, null]},
                  input: "$participants",
                },
              },
            ],
          },
        },
      },
      {
        $set: {
          digest: {$cond: ["$_isFullySigned", {$literal: envelopeDigest(doc)}, "$digest"]},
          status: {$cond: ["$_isFullySigned", "finalizing", "$status"]},
        },
      },
      {$unset: "_isFullySigned"},
    ],
    {returnDocument: "after", updatePipeline: true}
  );
  if (!updated) {
    // Lost a race: replay an identical decision, otherwise report why it cannot be taken.
    const latest = await loadEnvelope(input.envelopeId);
    const replay = priorDecision(latest, input);
    if (replay) {
      await recordAcceptance(latest, participant.id, input.audit);
      return replay;
    }
    assertOpen(latest, DateTime.utc());
    throw conflict("Envelope changed, try again");
  }
  await recordAcceptance(updated, participant.id, input.audit);
  // Only the write that flipped the envelope sees finalizing here, so work is queued once.
  if (updated.status === "finalizing") {
    await jobsPort?.enqueue({envelopeId: updated.id, kind: "finalize"});
  }
  return decisionResult(updated, participant.id);
};

export const decline = async ({
  envelopeId,
  participantId,
  requestId,
}: {
  envelopeId: string;
  participantId: string;
  requestId: string;
}): Promise<{status: string}> => {
  const doc = await loadEnvelope(envelopeId);
  const participant = doc.participants.find((p) => p.id === participantId);
  if (!participant) {
    throw new APIError({status: 404, title: "Participant not found"});
  }
  if (participant.signedAt) {
    throw conflict("Already signed", "already-signed");
  }
  const updated = await SigningEnvelope.findOneAndUpdate(
    {
      _id: doc._id,
      participants: {$elemMatch: {id: participantId, signedAt: null}},
      status: "sent",
    },
    {
      $set: {
        declinedBy: participantId,
        declineRequestId: requestId,
        status: "declined",
      },
    },
    {new: true}
  );
  if (updated) {
    return {status: updated.status};
  }
  const latest = await loadEnvelope(envelopeId);
  const record = latest as unknown as {declineRequestId?: string; declinedBy?: string};
  if (
    latest.status === "declined" &&
    record.declinedBy === participantId &&
    record.declineRequestId === requestId
  ) {
    return {status: latest.status};
  }
  throw conflict("Envelope is not open for declining");
};

export const voidEnvelope = async ({
  envelopeId,
  ownerId,
}: {
  envelopeId: string;
  ownerId: string;
}): Promise<{status: string}> => {
  const doc = await loadEnvelope(envelopeId);
  if (doc.ownerId !== ownerId) {
    throw new APIError({status: 404, title: "Envelope not found"});
  }
  const updated = await SigningEnvelope.findOneAndUpdate(
    {_id: doc._id, status: "sent"},
    {$set: {status: "voided"}},
    {new: true}
  );
  if (!updated) {
    throw conflict("Only a sent envelope can be voided");
  }
  return {status: updated.status};
};
