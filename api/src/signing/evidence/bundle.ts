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
