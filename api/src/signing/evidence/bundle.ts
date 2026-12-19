import type {SealedDecision, SealedManifest} from "./seal";

/** Everything an offline verifier needs besides the pinned public keys. */
export interface EvidenceBundle {
  certificate: string;
  decisions: SealedDecision[];
  /** Hash-chained audit events: each carries `seq`, `previousDigest` and `digest`. */
  events: Record<string, unknown>[];
  final: Buffer;
  finalPages: Buffer[];
  /** Canonical JSON of the frozen record (participants, spots, disclosure, page hashes). */
  frozenCanonical: string;
  manifest: SealedManifest;
  /** Approved mark images keyed by spot id. */
  marks: Record<string, Buffer>;
  original: Buffer;
  review: Buffer;
  reviewPages: Buffer[];
}

/** What finalize stores next to the manifest; binary members are base64. */
export interface StoredEvidence {
  certificate: string;
  completedAt: string;
  events: Record<string, unknown>[];
  finalPages: string[];
  frozenCanonical: string;
  marks: Record<string, string>;
}

/**
 * The owner's evidence export as it travels over HTTP: the bundle with every binary member
 * base64-encoded, plus the envelope id and the plain receipt.
 */
export interface SigningEvidenceExport {
  /** Audit events chained after the sealed head, such as downloads. The manifest does not seal them. */
  accessEvents?: Record<string, unknown>[];
  certificate: string;
  decisions: SealedDecision[];
  envelopeId: string;
  events: Record<string, unknown>[];
  final: string;
  finalPages: string[];
  frozenCanonical: string;
  manifest: SealedManifest;
  marks: Record<string, string>;
  original: string;
  receipt?: Record<string, unknown>;
  review: string;
  reviewPages: string[];
}
