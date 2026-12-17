import {findOneOrNone} from "@terreno/api";
import mongoose, {Schema} from "mongoose";

import type {DocumentLinkDocument, DocumentLinkModel} from "./documentLinkTypes";

const documentLinkSchema = new Schema<DocumentLinkDocument>(
  {
    codeDigest: {type: String},
    codeExpiresAt: {type: Date},
    codesSentAt: {default: [], type: [Date]},
    downloadCount: {default: 0, type: Number},
    expiresAt: {required: true, type: Date},
    failedCodeAttempts: {default: 0, type: Number},
    fileName: {required: true, type: String},
    filesReceived: {default: 0, type: Number},
    kind: {default: "share", enum: ["share", "request"], type: String},
    lockedAt: {type: Date},
    maxDownloads: {default: null, type: Number},
    maxFiles: {default: null, type: Number},
    note: {type: String},
    ownerId: {index: true, ref: "User", required: true, type: Schema.Types.ObjectId},
    recipientEmail: {required: true, type: String},
    revokedAt: {type: Date},
    senderName: {default: "", type: String},
    sessionDigest: {index: true, sparse: true, type: String},
    sessionExpiresAt: {type: Date},
    storageKey: {required: true, type: String},
    tokenDigest: {required: true, type: String, unique: true},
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
