import mongoose from "mongoose";

import type {GptRequestClaimDocument, GptRequestClaimModel} from "../types";

const gptRequestClaimSchema = new mongoose.Schema<GptRequestClaimDocument, GptRequestClaimModel>(
  {
    claimedAt: {
      description: "When the claim was taken, taken over, or last kept alive by its holder",
      required: true,
      type: Date,
    },
    expiresAt: {
      description: "When Mongo removes the claim (TTL)",
      required: true,
      type: Date,
    },
    failedAt: {
      description:
        "When the legacy request's turn failed; until expiry a repeat of it gets the failure",
      type: Date,
    },
    holder: {
      description:
        "Id of the request holding the claim; only it keeps the claim alive or releases it",
      type: String,
    },
    key: {
      description: "The owner, the history and the request id the claim is for",
      required: true,
      type: String,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

gptRequestClaimSchema.index({key: 1}, {unique: true});
gptRequestClaimSchema.index({expiresAt: 1}, {expireAfterSeconds: 0});

export const GptRequestClaim =
  (mongoose.models.GptRequestClaim as GptRequestClaimModel | undefined) ??
  mongoose.model<GptRequestClaimDocument, GptRequestClaimModel>(
    "GptRequestClaim",
    gptRequestClaimSchema
  );
