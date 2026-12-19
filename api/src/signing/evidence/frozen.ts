import {DateTime} from "luxon";

import type {SigningEnvelopeDocument} from "../../types/models/signingTypes";
import {canonicalJson, sha256Hex} from "./canonical";

/**
 * Canonical JSON of the record frozen at send: the hash of the original PDF, the disclosure and
 * intent text the signer is shown (with its version), the deadline, the pages (with the hash of
 * each review image when the renderer supplied one), the recipients and their spots. Evidence
 * exports carry these exact bytes so a verifier can recompute the digest every signer bound.
 */
export const frozenRecord = (doc: SigningEnvelopeDocument): string =>
  canonicalJson({
    disclosure: doc.disclosure
      ? {text: doc.disclosure.text, version: doc.disclosure.version}
      : undefined,
    envelopeId: doc.id,
    expiresAt:
      doc.disclosure && doc.expiresAt
        ? (DateTime.fromJSDate(doc.expiresAt).toUTC().toISO() ?? undefined)
        : undefined,
    intent: doc.disclosure?.intent,
    originalSha256: doc.originalSha256,
    pageHashes: doc.pages.every((page) => page.sha256) ? doc.pages.map((page) => page.sha256) : [],
    pages: doc.pages.map(({height, width}) => ({height, width})),
    participants: doc.participants.map((p) => ({email: p.email, id: p.id, name: p.name})),
    spots: doc.spots.map(({h, id, label, page, participantId, type, w, x, y}) => ({
      h,
      id,
      label,
      page,
      participantId,
      type,
      w,
      x,
      y,
    })),
  });

export const envelopeDigest = (doc: SigningEnvelopeDocument): string =>
  sha256Hex(frozenRecord(doc));
