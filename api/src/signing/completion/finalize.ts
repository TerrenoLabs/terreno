import {DateTime} from "luxon";
import {degrees, PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts} from "pdf-lib";
import {PNG} from "pngjs";

import {APIError} from "../../errors";
import type {
  SigningEnvelopeDocument,
  SigningMark,
  SigningSpot,
} from "../../types/models/signingTypes";
import type {SigningPorts, SigningStoragePort} from "../contracts";
import {
  appendAuditEvent,
  loadAuditChain,
  type SigningAuditRecord,
  SYSTEM_AUDIT_CONTEXT,
} from "../evidence/audit";
import type {StoredEvidence} from "../evidence/bundle";
import {canonicalJson, sha256Hex} from "../evidence/canonical";
import {envelopeDigest, frozenRecord} from "../evidence/frozen";
import {
  type SealedDecision,
  type SealedField,
  type SealedFieldType,
  sealDecision,
  sealManifest,
} from "../evidence/seal";
import {type RasterPage, rasterizePdf} from "../renderer/rasterize";
import {SigningEnvelope} from "../signingEnvelope";

type FinalizePorts = Pick<SigningPorts, "jobs" | "signer" | "storage">;

const MAX_FONT_SIZE = 24;

interface Placement {
  rotate: 0 | 90 | 180 | 270;
  x: number;
  y: number;
}

// Maps a point on the displayed page (top-left origin, y down) to the page's own coordinate
// space (bottom-left origin, y up), honouring the page rotation and crop box the review used.
const toPageSpace = (
  page: PDFPage,
  displayed: {x: number; y: number}
): {x: number; y: number; rotate: Placement["rotate"]} => {
  const box = page.getCropBox();
  const rotation = (((page.getRotation().angle % 360) + 360) % 360) as Placement["rotate"];
  const {x: dx, y: dy} = displayed;
  switch (rotation) {
    case 90:
      return {rotate: 90, x: box.x + dy, y: box.y + dx};
    case 180:
      return {rotate: 180, x: box.x + box.width - dx, y: box.y + dy};
    case 270:
      return {rotate: 270, x: box.x + box.width - dy, y: box.y + box.height - dx};
    default:
      return {rotate: 0, x: box.x + dx, y: box.y + box.height - dy};
  }
};

const decodePngMark = (mark: SigningMark["mark"]): Buffer | undefined =>
  mark.png ? Buffer.from(mark.png, "base64") : undefined;

const stampSpot = async ({
  font,
  mark,
  page,
  pageSize,
  pdf,
  spot,
}: {
  font: PDFFont;
  mark: SigningMark["mark"];
  page: PDFPage;
  pageSize: {height: number; width: number};
  pdf: PDFDocument;
  spot: SigningSpot;
}): Promise<void> => {
  const width = spot.w * pageSize.width;
  const height = spot.h * pageSize.height;
  // Anchor at the rectangle's displayed bottom-left; the content rotates with the page.
  const anchor = toPageSpace(page, {
    x: spot.x * pageSize.width,
    y: spot.y * pageSize.height + height,
  });
  const png = decodePngMark(mark);
  if (png) {
    const image = await pdf.embedPng(png);
    page.drawImage(image, {
      height,
      rotate: degrees(anchor.rotate),
      width,
      x: anchor.x,
      y: anchor.y,
    });
    return;
  }
  const text = mark.text?.trim() ?? "";
  if (!text) {
    throw new APIError({status: 422, title: `Mark for spot ${spot.id} is empty`});
  }
  // Shrink to fit so typed values never leave their rectangle.
  let size = Math.min(MAX_FONT_SIZE, height * 0.6);
  const textWidth = font.widthOfTextAtSize(text, size);
  if (textWidth > width) {
    size = (size * width) / textWidth;
  }
  const inset = (height - size) / 2 + size * 0.2;
  // Offset along the displayed "up" axis of the rectangle, expressed in page space.
  const lifted = toPageSpace(page, {
    x: spot.x * pageSize.width,
    y: spot.y * pageSize.height + height - inset,
  });
  page.drawText(text, {
    color: rgb(0, 0, 0),
    font,
    rotate: degrees(lifted.rotate),
    size,
    x: lifted.x,
    y: lifted.y,
  });
};

const stampPdf = async (
  original: Buffer,
  doc: Pick<SigningEnvelopeDocument, "marks" | "pages" | "spots">
): Promise<Buffer> => {
  const marksBySpot = new Map(doc.marks.map((entry) => [entry.id, entry.mark]));
  const missing = doc.spots.filter((spot) => !marksBySpot.has(spot.id));
  if (missing.length > 0) {
    throw new APIError({
      status: 409,
      title: `Missing approved marks for spots: ${missing.map((spot) => spot.id).join(", ")}`,
    });
  }
  const pdf = await PDFDocument.load(original, {updateMetadata: false});
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();
  for (const spot of doc.spots) {
    const page = pages[spot.page];
    const pageSize = doc.pages[spot.page];
    if (!page || !pageSize) {
      throw new APIError({status: 409, title: `Spot ${spot.id} is on a missing page`});
    }
    await stampSpot({
      font,
      mark: marksBySpot.get(spot.id) as SigningMark["mark"],
      page,
      pageSize,
      pdf,
      spot,
    });
  }
  return Buffer.from(await pdf.save());
};

const reviewPageKey = (envelopeId: string, index: number): string =>
  `review/${envelopeId}/page-${index}.png`;

/**
 * The bytes the sender sent (frozen at send) and the copy the review pages were rendered from.
 * They are the same upload; envelopes frozen without a separate sent copy use the review copy.
 */
export const loadSourceCopies = async (
  storage: SigningStoragePort,
  envelopeId: string
): Promise<{original: Buffer; review: Buffer} | undefined> => {
  const review = await storage.get(`review/${envelopeId}/original.pdf`);
  if (!review) {
    return undefined;
  }
  return {original: (await storage.get(`frozen/${envelopeId}`)) ?? review, review};
};

interface PixelRect {
  height: number;
  left: number;
  top: number;
  width: number;
}

// The rectangle a spot covers on a page image. A verifier places each appearance at this origin.
const spotPixels = (spot: SigningSpot, page: {height: number; width: number}): PixelRect => ({
  height: Math.max(1, Math.round(spot.h * page.height)),
  left: Math.round(spot.x * page.width),
  top: Math.round(spot.y * page.height),
  width: Math.max(1, Math.round(spot.w * page.width)),
});

/**
 * The exact appearance of one approved field: the pixels of its rectangle on the rendered final
 * page. Pixels are opaque; any part of the rectangle beyond the page edge stays transparent.
 */
const cropAppearance = (page: RasterPage, rect: PixelRect): Buffer => {
  const png = new PNG({height: rect.height, width: rect.width});
  png.data.fill(0);
  for (let row = 0; row < rect.height; row += 1) {
    for (let col = 0; col < rect.width; col += 1) {
      const x = rect.left + col;
      const y = rect.top + row;
      if (x < 0 || y < 0 || x >= page.width || y >= page.height) {
        continue;
      }
      const from = (y * page.width + x) * 4;
      const to = (row * rect.width + col) * 4;
      page.data.copy(png.data, to, from, from + 3);
      png.data[to + 3] = 255;
    }
  }
  return PNG.sync.write(png);
};

// Lays the opaque pixels of an appearance over a page image at the spot's origin.
const overlayAppearance = (page: PNG, rect: PixelRect, appearance: Buffer): void => {
  const mark = PNG.sync.read(appearance);
  for (let row = 0; row < mark.height; row += 1) {
    for (let col = 0; col < mark.width; col += 1) {
      const x = rect.left + col;
      const y = rect.top + row;
      const from = (row * mark.width + col) * 4;
      if (x < 0 || y < 0 || x >= page.width || y >= page.height || mark.data[from + 3] !== 255) {
        continue;
      }
      const to = (y * page.width + x) * 4;
      mark.data.copy(page.data, to, from, from + 3);
      page.data[to + 3] = 255;
    }
  }
};

const altered = (title: string): APIError =>
  new APIError({code: "acceptance-altered", status: 409, title});

export const acceptedAppearanceKey = (envelopeId: string, digest: string): string =>
  `accepted/${envelopeId}/${digest}.png`;

// What a mark is sealed as: a typed value as entered, a drawn mark as the digest of its image.
const sealedValue = (mark: SigningMark["mark"]): string => {
  const drawn = decodePngMark(mark);
  return drawn ? `sha256:${sha256Hex(drawn)}` : (mark.text?.trim() ?? "");
};

/**
 * Seals one signer's decision at the moment it is accepted. Renders that signer's marks on the
 * frozen pages, stores each field's appearance under its own digest, and signs the decision over
 * the frozen record digest, the audit head the signer acted after, and every field. The caller
 * stores the result in the same write that records the marks.
 */
export const sealAcceptance = async ({
  acceptedAt,
  doc,
  marks,
  participantId,
  previousEventDigest,
  requestId,
  signer,
  storage,
}: {
  acceptedAt: string;
  doc: SigningEnvelopeDocument;
  marks: SigningMark[];
  participantId: string;
  previousEventDigest: string;
  requestId: string;
  signer: FinalizePorts["signer"];
  storage: SigningStoragePort;
}): Promise<SealedDecision> => {
  const source = await loadSourceCopies(storage, doc.id);
  const spots = doc.spots.filter((spot) => spot.participantId === participantId);
  const marksBySpot = new Map(marks.map((entry) => [entry.id, entry.mark]));
  // A host whose renderer stored no review copy has no pages to render on: the decision is
  // still sealed over the values, and such an envelope cannot be completed.
  const rendered = source
    ? await rasterizePdf(await stampPdf(source.review, {marks, pages: doc.pages, spots}))
    : undefined;
  const fields: SealedField[] = [];
  for (const spot of spots) {
    const value = sealedValue(marksBySpot.get(spot.id) as SigningMark["mark"]);
    let appearanceSha256 = sha256Hex(value);
    if (rendered) {
      const page = rendered[spot.page];
      if (!page) {
        throw new APIError({status: 409, title: `Spot ${spot.id} is on a missing page`});
      }
      const appearance = cropAppearance(page, spotPixels(spot, page));
      appearanceSha256 = sha256Hex(appearance);
      const key = acceptedAppearanceKey(doc.id, appearanceSha256);
      if (!(await storage.get(key))) {
        await storage.put(key, appearance);
      }
    }
    fields.push({
      appearanceSha256,
      markSha256: sha256Hex(value),
      spotId: spot.id,
      type: spot.type as SealedFieldType,
      value,
    });
  }
  return sealDecision({
    acceptedAt,
    // Left out, not undefined, when there is none: a stored undefined would come back as null.
    ...(doc.disclosure ? {disclosureVersion: doc.disclosure.version} : {}),
    fields,
    frozenDigest: envelopeDigest(doc),
    participantId,
    previousEventDigest,
    requestId,
    signer,
  });
};

const EVENT_WAIT_ATTEMPTS = 20;
const EVENT_WAIT_MS = 100;

/**
 * The audit chain once it names every stored decision. A signer's events are chained right after
 * the write that recorded the decision, so a racing final signer may arrive a moment before
 * them; this waits briefly, then fails closed.
 */
const chainWithDecisions = async (
  envelopeId: string,
  digests: string[]
): Promise<SigningAuditRecord[]> => {
  for (let attempt = 0; ; attempt += 1) {
    const chain = await loadAuditChain(envelopeId);
    const hasAll = digests.every((digest) =>
      chain.some((event) => event.type === "decision-accepted" && event.decisionDigest === digest)
    );
    if (hasAll) {
      return chain;
    }
    if (attempt >= EVENT_WAIT_ATTEMPTS) {
      throw altered("An accepted decision is missing from the audit trail");
    }
    await new Promise((resolve) => setTimeout(resolve, EVENT_WAIT_MS));
  }
};

interface Accepted {
  chain: SigningAuditRecord[];
  /** Sealed decisions in the order the audit trail accepted them. */
  decisions: SealedDecision[];
  /** The appearance each signer approved, per spot id. */
  marks: Record<string, Buffer>;
}

/**
 * Checks everything stored at acceptance against the frozen record before anything is completed:
 * the frozen digest and original hash, one sealed decision per participant whose seal digest
 * still matches its content, the marks and appearances each seal names, and the audit trail.
 * Any missing or changed value refuses completion.
 */
const loadAccepted = async ({
  doc,
  original,
  storage,
}: {
  doc: SigningEnvelopeDocument;
  original: Buffer;
  storage: SigningStoragePort;
}): Promise<Accepted> => {
  const frozenDigest = envelopeDigest(doc);
  if (doc.digest !== frozenDigest) {
    throw altered("The frozen record changed after signing");
  }
  if (doc.originalSha256 && doc.originalSha256 !== sha256Hex(original)) {
    throw altered("The frozen original changed after it was sent");
  }
  const marksBySpot = new Map(doc.marks.map((entry) => [entry.id, entry.mark]));
  const marks: Record<string, Buffer> = {};
  const sealed: SealedDecision[] = [];
  for (const participant of doc.participants) {
    const decision = participant.decision as SealedDecision | undefined;
    if (!decision || !participant.signedAt) {
      throw altered(`No sealed decision for participant ${participant.id}`);
    }
    const {digest, keyId: _keyId, signature: _signature, ...payload} = decision;
    const spots = doc.spots.filter((spot) => spot.participantId === participant.id);
    const isIntact =
      sha256Hex(canonicalJson(payload)) === digest &&
      decision.participantId === participant.id &&
      decision.frozenDigest === frozenDigest &&
      decision.requestId === participant.requestId &&
      decision.acceptedAt === DateTime.fromJSDate(participant.signedAt).toUTC().toISO() &&
      (decision.disclosureVersion ?? undefined) === doc.disclosure?.version &&
      Array.isArray(decision.fields) &&
      decision.fields.length === spots.length;
    if (!isIntact) {
      throw altered(`The sealed decision of participant ${participant.id} was altered`);
    }
    for (const spot of spots) {
      const field = decision.fields.find((candidate) => candidate.spotId === spot.id);
      const mark = marksBySpot.get(spot.id);
      const value = mark ? sealedValue(mark) : undefined;
      if (!field || field.type !== spot.type || field.value !== value) {
        throw altered(`The approved mark for spot ${spot.id} was altered`);
      }
      if (field.markSha256 !== sha256Hex(field.value)) {
        throw altered(`The approved mark for spot ${spot.id} was altered`);
      }
      const appearance = await storage.get(acceptedAppearanceKey(doc.id, field.appearanceSha256));
      if (!appearance || sha256Hex(appearance) !== field.appearanceSha256) {
        throw altered(`The approved appearance for spot ${spot.id} is missing`);
      }
      marks[spot.id] = appearance;
    }
    sealed.push(decision);
  }
  const chain = await chainWithDecisions(
    doc.id,
    sealed.map((decision) => decision.digest)
  );
  const seqOf = (decision: SealedDecision): number =>
    chain.find(
      (event) => event.type === "decision-accepted" && event.decisionDigest === decision.digest
    )?.seq as number;
  for (const decision of sealed) {
    const isChained =
      decision.previousEventDigest === frozenDigest ||
      chain.some(
        (event) => event.digest === decision.previousEventDigest && event.seq < seqOf(decision)
      );
    if (!isChained) {
      throw altered(`The decision of participant ${decision.participantId} left the audit trail`);
    }
  }
  return {chain, decisions: sealed.sort((a, b) => seqOf(a) - seqOf(b)), marks};
};

/**
 * Final page images: the frozen review pixels plus every approved appearance. Empty when the
 * frozen record has no page hashes. The stored review images must be the ones hashed at prepare.
 */
const composeFinalPages = async ({
  doc,
  marks,
  storage,
}: {
  doc: SigningEnvelopeDocument;
  marks: Record<string, Buffer>;
  storage: SigningStoragePort;
}): Promise<Buffer[]> => {
  const finalPages: Buffer[] = [];
  const hasPageHashes = doc.pages.length > 0 && doc.pages.every((page) => page.sha256);
  if (!hasPageHashes) {
    return finalPages;
  }
  for (const [index, frozen] of doc.pages.entries()) {
    const reviewPng = await storage.get(reviewPageKey(doc.id, index));
    if (!reviewPng || sha256Hex(reviewPng) !== frozen.sha256) {
      throw new APIError({status: 409, title: `Frozen review page ${index + 1} is missing`});
    }
    const page = PNG.sync.read(reviewPng);
    for (const spot of doc.spots.filter((candidate) => candidate.page === index)) {
      overlayAppearance(page, spotPixels(spot, page), marks[spot.id]);
    }
    finalPages.push(PNG.sync.write(page));
  }
  return finalPages;
};

const certificateFor = ({
  completedAt,
  decisions,
  doc,
}: {
  completedAt: string;
  decisions: SealedDecision[];
  doc: SigningEnvelopeDocument;
}): string =>
  [
    "Certificate of completion",
    `Envelope: ${doc.id}`,
    `Frozen record digest: ${doc.digest ?? ""}`,
    ...(doc.originalSha256 ? [`Original SHA-256: ${doc.originalSha256}`] : []),
    ...(doc.disclosure ? [`Disclosure version: ${doc.disclosure.version}`] : []),
    ...decisions.map((decision) => {
      const participant = doc.participants.find((p) => p.id === decision.participantId);
      return `Signed by ${participant?.name ?? decision.participantId} <${participant?.email ?? ""}> at ${decision.acceptedAt} (decision ${decision.digest})`;
    }),
    `Completed: ${completedAt}`,
    "This is an application attestation of an email-verified signature, not a signer-owned certificate.",
  ].join("\n");

const parseStored = <T>(bytes: Buffer): T => JSON.parse(bytes.toString("utf8")) as T;

/**
 * The durable `finalize` job. Stamps approved marks onto the frozen pages, uploads the final PDF,
 * seals each decision and a manifest over every artifact, and only then marks the envelope
 * completed and queues the single `completed` job. Every step is safe to repeat: objects are
 * create-only and a retry reuses what an earlier attempt already wrote.
 */
export const finalize = async (
  envelopeId: string,
  {jobs, signer, storage}: FinalizePorts
): Promise<void> => {
  const doc = await SigningEnvelope.findOneOrNone({_id: envelopeId});
  if (!doc) {
    throw new APIError({status: 404, title: "Envelope not found"});
  }
  if (doc.status === "completed") {
    return;
  }
  if (doc.status !== "finalizing") {
    throw new APIError({status: 409, title: "Envelope is not finalizing"});
  }

  const source = await loadSourceCopies(storage, envelopeId);
  if (!source) {
    throw new APIError({status: 409, title: "Frozen original is missing"});
  }

  const finalKey = `final/${envelopeId}/final.pdf`;
  const manifestKey = `final/${envelopeId}/manifest.json`;
  const decisionsKey = `final/${envelopeId}/decisions.json`;
  const evidenceKey = `final/${envelopeId}/evidence.json`;
  // A crash after the upload leaves the published bytes in place; reuse them, never rewrite.
  let finalPdf = await storage.get(finalKey);
  if (!finalPdf) {
    finalPdf = await stampPdf(source.review, doc);
    await storage.put(finalKey, finalPdf);
  }

  const existingManifest = await storage.get(manifestKey);
  if (!existingManifest) {
    // The manifest is sealed over the stored decisions and evidence, so a retry reuses them as
    // written instead of sealing a second, different set.
    const storedEvidence = await storage.get(evidenceKey);
    let evidence: StoredEvidence;
    let decisions: SealedDecision[];
    if (storedEvidence) {
      evidence = parseStored<StoredEvidence>(storedEvidence);
      decisions = parseStored<SealedDecision[]>((await storage.get(decisionsKey)) as Buffer);
    } else {
      // Nothing is sealed here: the decisions and the trail were written at acceptance, and are
      // only checked and copied into the evidence.
      const accepted = await loadAccepted({doc, original: source.original, storage});
      const {marks} = accepted;
      decisions = accepted.decisions;
      const finalPages = await composeFinalPages({doc, marks, storage});
      if (!(await storage.get(decisionsKey))) {
        await storage.put(decisionsKey, Buffer.from(JSON.stringify(decisions), "utf8"));
      }
      // A retry after a crash reuses the completion event an earlier attempt chained.
      const completedEvent =
        accepted.chain.find((event) => event.type === "completed") ??
        (await appendAuditEvent({
          ...SYSTEM_AUDIT_CONTEXT,
          envelopeId,
          revision: doc.revision,
          type: "completed",
        }));
      const events = accepted.chain.filter((event) => event.seq < completedEvent.seq);
      events.push(completedEvent);
      const completedAt = completedEvent.at as string;
      evidence = {
        certificate: certificateFor({completedAt, decisions, doc}),
        completedAt,
        events,
        finalPages: finalPages.map((page) => page.toString("base64")),
        frozenCanonical: frozenRecord(doc),
        marks: Object.fromEntries(
          Object.entries(marks).map(([spotId, png]) => [spotId, png.toString("base64")])
        ),
      };
      await storage.put(evidenceKey, Buffer.from(JSON.stringify(evidence), "utf8"));
    }
    const artifacts: Record<string, string> = {
      certificate: sha256Hex(evidence.certificate),
      final: sha256Hex(finalPdf),
      original: sha256Hex(source.original),
      review: sha256Hex(source.review),
    };
    for (const [index, page] of evidence.finalPages.entries()) {
      artifacts[`finalPage:${index}`] = sha256Hex(Buffer.from(page, "base64"));
      artifacts[`reviewPage:${index}`] = doc.pages[index].sha256 as string;
    }
    for (const [spotId, png] of Object.entries(evidence.marks)) {
      artifacts[`mark:${spotId}`] = sha256Hex(Buffer.from(png, "base64"));
    }
    const manifest = await sealManifest({
      artifacts,
      completedAt: evidence.completedAt,
      decisions,
      eventHead: evidence.events[evidence.events.length - 1].digest as string,
      frozenDigest: doc.digest ?? "",
      signer,
    });
    await storage.put(manifestKey, Buffer.from(JSON.stringify(manifest), "utf8"));
  }

  // Only the attempt that flips finalizing to completed announces it.
  const completed = await SigningEnvelope.findOneAndUpdate(
    {_id: envelopeId, status: "finalizing"},
    {$set: {status: "completed"}},
    {returnDocument: "after"}
  );
  if (completed) {
    await jobs.enqueue({envelopeId, kind: "completed"});
  }
};
