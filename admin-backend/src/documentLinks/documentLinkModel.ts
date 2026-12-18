import {findOneOrNone} from "@terreno/api";
import mongoose, {Schema} from "mongoose";

import type {DocumentLinkDocument, DocumentLinkModel} from "./documentLinkTypes";

const documentLinkSchema = new Schema<DocumentLinkDocument>(
  {
    codeDigest: {
      description: "Digest of the current one-time email code; the code itself is never stored",
      type: String,
    },
    codeExpiresAt: {
      description: "When the current one-time email code stops being accepted",
      type: Date,
    },
    codesSentAt: {
      default: [],
      description: "Times codes were emailed, used to cap how many resends a link allows",
      type: [Date],
    },
    downloadCount: {default: 0, description: "How many downloads this link has used", type: Number},
    expiresAt: {description: "When the link stops working", required: true, type: Date},
    failedCodeAttempts: {
      default: 0,
      description:
        "Wrong codes entered since the last code was issued; reaching the limit locks the link",
      type: Number,
    },
    fileName: {
      description: "Display name of the shared file, or of the requested upload",
      required: true,
      type: String,
    },
    filesReceived: {
      default: 0,
      description: "How many files a request link has received",
      type: Number,
    },
    kind: {
      default: "share",
      description: "Whether the link shares a file out (share) or collects uploads (request)",
      enum: ["share", "request"],
      type: String,
    },
    lockedAt: {description: "When too many wrong codes locked the link", type: Date},
    maxDownloads: {
      default: null,
      description: "Download limit for the link; null means unlimited",
      type: Number,
    },
    maxFiles: {
      default: null,
      description: "Upload limit for a request link; null means unlimited",
      type: Number,
    },
    note: {description: "Optional message from the owner shown to the recipient", type: String},
    ownerId: {
      description: "The user who created the link",
      index: true,
      ref: "User",
      required: true,
      type: Schema.Types.ObjectId,
    },
    receivedNames: {
      default: [],
      description:
        "File names already taken in a request link folder, reserved atomically so uploads never overwrite each other",
      type: [String],
    },
    recipientEmail: {
      description: "Email address the one-time codes are sent to",
      required: true,
      type: String,
    },
    revokedAt: {description: "When the owner revoked the link", type: Date},
    senderName: {
      default: "",
      description: "Name of the sender shown to the recipient",
      type: String,
    },
    sessionDigest: {
      description: "Digest of the recipient session token issued after a code is verified",
      index: true,
      sparse: true,
      type: String,
    },
    sessionExpiresAt: {description: "When the recipient session stops being accepted", type: Date},
    sharedVersion: {
      description:
        "Last-write time of the shared file when the link was made; a replaced file stops being served",
      type: String,
    },
    storageKey: {
      description: "Storage key of the shared file, or the folder uploads go to",
      required: true,
      type: String,
    },
    tokenDigest: {
      description: "Digest of the secret link token; the token itself is never stored",
      required: true,
      type: String,
      unique: true,
    },
  },
  {
    strict: "throw",
    timestamps: {createdAt: "created", updatedAt: "updated"},
    // checkModelsStrict in an app startup requires strict "throw" and virtuals on every model.
    toJSON: {virtuals: true},
    toObject: {virtuals: true},
  }
);

documentLinkSchema.plugin(findOneOrNone);

export const DocumentLink: DocumentLinkModel =
  (mongoose.models.DocumentLink as DocumentLinkModel | undefined) ??
  (mongoose.model<DocumentLinkDocument>(
    "DocumentLink",
    documentLinkSchema
  ) as unknown as DocumentLinkModel);
