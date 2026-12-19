import type mongoose from "mongoose";
import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "../../plugins";

export type SigningEnvelopeStatus =
  | "draft"
  | "sent"
  | "finalizing"
  | "completed"
  | "declined"
  | "voided"
  | "expired";

/** A guest credential. Only its digest is stored; `kind` keeps a cookie from acting as a bearer. */
interface SigningSession {
  hash: string;
  kind: "bearer" | "cookie";
  expires: Date;
}

export type SigningOutboxKind = "code" | "invite" | "recover" | "retrieve";

/** One queued mail. The payload is sealed by the KMS port and erased once it is settled. */
export interface SigningOutboxEntry {
  deliveryId: string;
  kind: SigningOutboxKind;
  participantId: string;
  status: "pending" | "delivered" | "superseded" | "expired";
  ciphertext?: string;
  created: Date;
  expires?: Date;
  delivered?: Date;
  attempts: number;
}

export interface SigningParticipant {
  id: string;
  name: string;
  /** Lowercased mailbox frozen when the envelope is sent. */
  email: string;
  invitationHash?: string;
  /** Set once the link passed a code check; from then on it only identifies the recipient to recover. */
  invitationRedeemedAt?: Date;
  /** Pending replacement link from a recovery request; it takes over once redeemed. */
  recoveryHash?: string;
  codeHash?: string;
  /** Digest of the link the code was requested through; the code redeems that link only. */
  codeLinkHash?: string;
  /** S256 PKCE challenge a native device registered when it asked for the code. */
  codeChallenge?: string;
  codeExpires?: Date;
  codeAttempts?: number;
  /** One-time link to the completed copy; replaced by a resend and cleared once redeemed. */
  retrievalHash?: string;
  retrievalExpires?: Date;
  sessions: SigningSession[];
  signedAt?: Date;
  requestId?: string;
  requestHash?: string;
  /** The decision sealed when this participant signed (a `SealedDecision`). */
  decision?: Record<string, unknown>;
}

export interface SigningSpot {
  id: string;
  label?: string;
  page: number;
  participantId: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SigningMark {
  id: string;
  mark: {kind: string; png?: string; text?: string};
}

// biome-ignore lint/complexity/noBannedTypes: No methods.
type SigningEnvelopeMethods = {};

interface SigningEnvelopeStatics
  extends FindExactlyOnePlugin<SigningEnvelopeDocument>,
    FindOneOrNonePlugin<SigningEnvelopeDocument> {}

export interface SigningEnvelopeModel
  extends mongoose.Model<SigningEnvelopeDocument, object, SigningEnvelopeMethods>,
    SigningEnvelopeStatics {}

export interface SigningEnvelopeDocument extends mongoose.Document {
  _id: mongoose.Types.ObjectId;
  id: string;
  ownerId: string;
  status: SigningEnvelopeStatus;
  revision: number;
  /** Displayed page sizes; `sha256` is the hash of the frozen review image when known. */
  pages: {height: number; sha256?: string; width: number}[];
  participants: SigningParticipant[];
  outbox: SigningOutboxEntry[];
  spots: SigningSpot[];
  marks: SigningMark[];
  digest?: string;
  /** Signing deadline; after it no link or code is mailed or accepted. */
  expiresAt?: Date;
  declinedBy?: string;
  declineRequestId?: string;
  frozenKey?: string;
  /** When the final copy was sealed; starts the retention period. */
  completedAt?: Date;
  /** Set when retention disposed of the stored objects; the record keeps no content. */
  disposedAt?: Date;
  sourceDigest?: string;
  /** Disclosure and intent text frozen at send, with the host's version label. */
  disclosure?: {intent: string; text: string; version: string};
  /** SHA-256 (hex) of the PDF bytes frozen at send. */
  originalSha256?: string;
  signature?: {keyId: string; signature: string};
  created: Date;
  updated: Date;
}
