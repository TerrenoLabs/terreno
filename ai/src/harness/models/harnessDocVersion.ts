import mongoose from "mongoose";

import type {HarnessDocVersionDocument, HarnessDocVersionModel} from "../../types/harness";

const harnessDocVersionSchema = new mongoose.Schema<
  HarnessDocVersionDocument,
  HarnessDocVersionModel
>(
  {
    // Written by hand, inside the commit's session.
    created: {description: "When this version was written", type: Date},
    kind: {
      description: "The `defineDoc` kind this version belongs to",
      required: true,
      type: String,
    },
    scopeId: {
      description: "Conversation id or task id the document is scoped to",
      required: true,
      type: String,
    },
    seq: {
      default: 0,
      description:
        "Conversation message seq (conversation scope) or task step (task scope) at the write",
      type: Number,
    },
    value: {
      description: "Document value (JSON) at this version",
      type: mongoose.Schema.Types.Mixed,
    },
  },
  {
    minimize: false,
    strict: "throw",
    toJSON: {virtuals: true},
    toObject: {virtuals: true},
  }
);

harnessDocVersionSchema.index({kind: 1, scopeId: 1, seq: -1});

export const registerHarnessDocVersion = (): HarnessDocVersionModel => {
  if (mongoose.models.HarnessDocVersion) {
    return mongoose.models.HarnessDocVersion as HarnessDocVersionModel;
  }
  return mongoose.model<HarnessDocVersionDocument, HarnessDocVersionModel>(
    "HarnessDocVersion",
    harnessDocVersionSchema
  );
};
