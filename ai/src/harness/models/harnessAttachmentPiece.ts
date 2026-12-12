import mongoose from "mongoose";

import type {
  HarnessAttachmentPieceDocument,
  HarnessAttachmentPieceModel,
} from "../../types/harness";

const harnessAttachmentPieceSchema = new mongoose.Schema<
  HarnessAttachmentPieceDocument,
  HarnessAttachmentPieceModel
>(
  {
    conversationId: {
      description: "The conversation that kept the file; a read for any other finds nothing",
      ref: "HarnessConversation",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
    data: {description: "The piece's bytes", required: true, type: Buffer},
    expiresAt: {
      description: "When Mongo removes a piece whose answer never committed (TTL)",
      required: true,
      type: Date,
    },
    fileKey: {
      description: "The kept file the piece belongs to",
      required: true,
      type: String,
    },
    index: {description: "The piece's place in the file, from 0", required: true, type: Number},
  },
  {strict: "throw"}
);

harnessAttachmentPieceSchema.index({fileKey: 1, index: 1}, {unique: true});
// A read is scoped to its conversation, and a deleted chat drops every piece it kept.
harnessAttachmentPieceSchema.index({conversationId: 1, fileKey: 1, index: 1});
harnessAttachmentPieceSchema.index({expiresAt: 1}, {expireAfterSeconds: 0});

/** The `HarnessAttachmentPiece` model on the default connection, registered once. */
export const registerHarnessAttachmentPiece = (): HarnessAttachmentPieceModel =>
  (mongoose.models.HarnessAttachmentPiece as HarnessAttachmentPieceModel | undefined) ??
  mongoose.model<HarnessAttachmentPieceDocument, HarnessAttachmentPieceModel>(
    "HarnessAttachmentPiece",
    harnessAttachmentPieceSchema
  );
