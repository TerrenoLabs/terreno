import mongoose from "mongoose";
import {createdUpdatedPlugin, findExactlyOne, findOneOrNone} from "../plugins";
import type {SigningEnvelopeDocument, SigningEnvelopeModel} from "../types/models/signingTypes";

const signingEnvelopeSchema = new mongoose.Schema<SigningEnvelopeDocument, SigningEnvelopeModel>(
  {
    digest: {description: "Digest of the frozen document and assignments", type: String},
    frozenKey: {description: "Storage key of the private copy frozen at send", type: String},
    marks: {default: [], description: "Recorded signer marks", type: mongoose.Schema.Types.Mixed},
    ownerId: {description: "The sender", index: true, required: true, type: String},
    pages: {default: [], description: "Prepared page sizes", type: mongoose.Schema.Types.Mixed},
    participants: {
      default: [],
      description: "Recipients with hashed access secrets",
      type: mongoose.Schema.Types.Mixed,
    },
    revision: {default: 0, description: "Draft revision for stale-write checks", type: Number},
    signature: {description: "Seal over the digest", type: mongoose.Schema.Types.Mixed},
    sourceDigest: {
      description: "Digest of the staged upload the pages were prepared from",
      type: String,
    },
    spots: {default: [], description: "Field placements", type: mongoose.Schema.Types.Mixed},
    status: {
      default: "draft",
      description: "Envelope lifecycle state",
      enum: ["draft", "sent", "finalizing", "completed"],
      type: String,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

signingEnvelopeSchema.plugin(createdUpdatedPlugin);
signingEnvelopeSchema.plugin(findExactlyOne);
signingEnvelopeSchema.plugin(findOneOrNone);

export const SigningEnvelope =
  (mongoose.models.SigningEnvelope as SigningEnvelopeModel | undefined) ??
  mongoose.model<SigningEnvelopeDocument, SigningEnvelopeModel>(
    "SigningEnvelope",
    signingEnvelopeSchema
  );
