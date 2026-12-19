import mongoose from "mongoose";
import {createdUpdatedPlugin, findExactlyOne, findOneOrNone} from "../plugins";
import type {SigningEnvelopeDocument, SigningEnvelopeModel} from "../types/models/signingTypes";

const signingEnvelopeSchema = new mongoose.Schema<SigningEnvelopeDocument, SigningEnvelopeModel>(
  {
    completedAt: {description: "When the final copy was sealed", type: Date},
    declinedBy: {description: "Participant who declined", type: String},
    declineRequestId: {description: "Request id of the decline", type: String},
    digest: {description: "Digest of the frozen document and assignments", type: String},
    disclosure: {
      description: "Disclosure and intent text frozen at send, with its version",
      type: mongoose.Schema.Types.Mixed,
    },
    disposedAt: {description: "When retention deleted the stored objects", type: Date},
    expiresAt: {description: "Deadline after which signing is refused", type: Date},
    frozenKey: {description: "Storage key of the private copy frozen at send", type: String},
    marks: {default: [], description: "Recorded signer marks", type: mongoose.Schema.Types.Mixed},
    originalSha256: {description: "SHA-256 of the PDF bytes frozen at send", type: String},
    outbox: {
      default: [],
      description: "Durable mail outbox; payloads are KMS-sealed until settled",
      type: mongoose.Schema.Types.Mixed,
    },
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
      enum: ["draft", "sent", "finalizing", "completed", "declined", "voided", "expired"],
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
