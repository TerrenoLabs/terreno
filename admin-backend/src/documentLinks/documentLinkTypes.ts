import type {FindOneOrNonePlugin} from "@terreno/api";
import type {Document, Model, Types} from "mongoose";

type DocumentLinkKind = "share" | "request";

export type DocumentLinkStatus = "active" | "expired" | "revoked" | "used" | "locked";

interface DocumentLinkFields {
  codeDigest?: string | null;
  codeExpiresAt?: Date | null;
  codesSentAt: Date[];
  downloadCount: number;
  expiresAt: Date;
  failedCodeAttempts: number;
  fileName: string;
  filesReceived: number;
  kind: DocumentLinkKind;
  lockedAt?: Date | null;
  maxDownloads?: number | null;
  maxFiles?: number | null;
  note?: string | null;
  ownerId: Types.ObjectId;
  receivedNames?: string[];
  recipientEmail: string;
  revokedAt?: Date | null;
  senderName: string;
  sessionDigest?: string | null;
  sessionExpiresAt?: Date | null;
  sharedVersion?: string | null;
  storageKey: string;
  tokenDigest: string;
}

interface DocumentLinkTimestamps {
  created: Date;
  updated: Date;
}

export type DocumentLinkDocument = Document<Types.ObjectId> &
  DocumentLinkFields &
  DocumentLinkTimestamps;

export type DocumentLinkModel = Model<DocumentLinkDocument> &
  FindOneOrNonePlugin<DocumentLinkDocument>;

/** The only shape a link leaves the server in. Never holds a digest or the storage key. */
export type DocumentLinkView = {
  _id: string;
  created: string;
  downloadCount: number;
  expiresAt: string;
  fileName: string;
  filesReceived: number;
  kind: DocumentLinkKind;
  maxDownloads: number | null;
  maxFiles: number | null;
  note: string | null;
  recipientEmail: string;
  revokedAt: string | null;
  status: DocumentLinkStatus;
};
