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

export interface SigningParticipant {
  id: string;
  name: string;
  /** Lowercased mailbox frozen when the envelope is sent. */
  email: string;
  invitationHash?: string;
  codeHash?: string;
  codeExpires?: Date;
  codeAttempts?: number;
  sessionHashes: string[];
  signedAt?: Date;
  requestId?: string;
  requestHash?: string;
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
export type SigningEnvelopeMethods = {};

export interface SigningEnvelopeStatics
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
  pages: {height: number; width: number}[];
  participants: SigningParticipant[];
  spots: SigningSpot[];
  marks: SigningMark[];
  digest?: string;
  expiresAt?: Date;
  declinedBy?: string;
  declineRequestId?: string;
  frozenKey?: string;
  sourceDigest?: string;
  signature?: {keyId: string; signature: string};
  created: Date;
  updated: Date;
}
