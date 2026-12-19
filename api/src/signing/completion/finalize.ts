import {DateTime} from "luxon";
import {degrees, PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts} from "pdf-lib";

import {APIError} from "../../errors";
import type {
  SigningEnvelopeDocument,
  SigningMark,
  SigningSpot,
} from "../../types/models/signingTypes";
import type {SigningPorts} from "../contracts";
import {sha256Hex} from "../evidence/canonical";
import {
  type SealedDecision,
  type SealedField,
  type SealedFieldType,
  sealDecision,
  sealManifest,
} from "../evidence/seal";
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

const stampPdf = async (original: Buffer, doc: SigningEnvelopeDocument): Promise<Buffer> => {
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

const markBytes = (mark: SigningMark["mark"]): Buffer =>
  decodePngMark(mark) ?? Buffer.from(mark.text?.trim() ?? "", "utf8");

/**
 * Seals one decision per participant from what each signer approved, in signing order. Each
 * decision names the digest before it, so removing or reordering one breaks the chain.
 */
const sealDecisions = async (
  doc: SigningEnvelopeDocument,
  signer: FinalizePorts["signer"]
): Promise<SealedDecision[]> => {
  const marksBySpot = new Map(doc.marks.map((entry) => [entry.id, entry.mark]));
  const signed = doc.participants
    .filter((participant) => participant.signedAt)
    .sort(
      (a, b) =>
        DateTime.fromJSDate(a.signedAt as Date).toMillis() -
        DateTime.fromJSDate(b.signedAt as Date).toMillis()
    );
  const frozenDigest = doc.digest ?? "";
  const decisions: SealedDecision[] = [];
  let previousEventDigest = frozenDigest;
  for (const participant of signed) {
    const fields: SealedField[] = doc.spots
      .filter((spot) => spot.participantId === participant.id && marksBySpot.has(spot.id))
      .map((spot) => {
        const mark = marksBySpot.get(spot.id) as SigningMark["mark"];
        const digest = sha256Hex(markBytes(mark));
        return {
          appearanceSha256: digest,
          markSha256: digest,
          spotId: spot.id,
          type: spot.type as SealedFieldType,
          value: mark.text?.trim() ?? "",
        };
      });
    const decision = await sealDecision({
      acceptedAt:
        DateTime.fromJSDate(participant.signedAt as Date)
          .toUTC()
          .toISO() ?? "",
      fields,
      frozenDigest,
      participantId: participant.id,
      previousEventDigest,
      requestId: participant.requestId ?? "",
      signer,
    });
    decisions.push(decision);
    previousEventDigest = decision.digest;
  }
  return decisions;
};

/**
 * The durable `finalize` job. Stamps approved marks onto the frozen pages, uploads the final PDF,
 * seals a manifest over it, and only then marks the envelope completed and queues the single
 * `completed` job. Every step is safe to repeat: objects are create-only and a retry reuses what
 * an earlier attempt already wrote.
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

  const original = await storage.get(`review/${envelopeId}/original.pdf`);
  if (!original) {
    throw new APIError({status: 409, title: "Frozen original is missing"});
  }

  const finalKey = `final/${envelopeId}/final.pdf`;
  const manifestKey = `final/${envelopeId}/manifest.json`;
  const decisionsKey = `final/${envelopeId}/decisions.json`;
  // A crash after the upload leaves the published bytes in place; reuse them, never rewrite.
  let finalPdf = await storage.get(finalKey);
  if (!finalPdf) {
    finalPdf = await stampPdf(original, doc);
    await storage.put(finalKey, finalPdf);
  }

  const existingManifest = await storage.get(manifestKey);
  if (!existingManifest) {
    // The manifest is sealed over the stored decisions, so a retry reuses them as written.
    const storedDecisions = await storage.get(decisionsKey);
    let decisions: SealedDecision[];
    if (storedDecisions) {
      decisions = JSON.parse(storedDecisions.toString("utf8")) as SealedDecision[];
    } else {
      decisions = await sealDecisions(doc, signer);
      await storage.put(decisionsKey, Buffer.from(JSON.stringify(decisions), "utf8"));
    }
    const manifest = await sealManifest({
      artifacts: {
        "final.pdf": sha256Hex(finalPdf),
        "original.pdf": sha256Hex(original),
      },
      completedAt: new Date().toISOString(),
      decisions,
      eventHead: doc.digest ?? "",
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
