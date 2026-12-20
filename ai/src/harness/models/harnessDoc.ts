import {findExactlyOne, findOneOrNone} from "@terreno/api";
import mongoose from "mongoose";

import type {HarnessDocDocument, HarnessDocModel} from "../../types/harness";

const harnessDocSchema = new mongoose.Schema<HarnessDocDocument, HarnessDocModel>(
  {
    // Written by hand: the shared timestamp plugin re-issues updateOne outside the session.
    created: {description: "When the document was first written", type: Date},
    kind: {
      description: "The `defineDoc` kind this document belongs to",
      required: true,
      type: String,
    },
    revision: {
      default: 0,
      description:
        "Count of committed writes; a write based on a loaded value only commits at the revision it read",
      type: Number,
    },
    scopeId: {
      description: "Conversation id or task id the document is scoped to",
      required: true,
      type: String,
    },
    seq: {
      default: 0,
      description:
        "Conversation message seq (conversation scope) or task step (task scope) at the last write",
      type: Number,
    },
    updated: {description: "When the document was last written", type: Date},
    value: {
      description: "Latest value (JSON), validated against the definition's schema",
      type: mongoose.Schema.Types.Mixed,
    },
    version: {
      description: "Definition version that wrote the value",
      required: true,
      type: Number,
    },
  },
  {
    // Keep empty objects: `{}` is a meaningful document value.
    minimize: false,
    strict: "throw",
    toJSON: {virtuals: true},
    toObject: {virtuals: true},
  }
);

harnessDocSchema.plugin(findOneOrNone);
harnessDocSchema.plugin(findExactlyOne);
harnessDocSchema.index({kind: 1, scopeId: 1}, {unique: true});

export const registerHarnessDoc = (): HarnessDocModel => {
  if (mongoose.models.HarnessDoc) {
    return mongoose.models.HarnessDoc as HarnessDocModel;
  }
  return mongoose.model<HarnessDocDocument, HarnessDocModel>("HarnessDoc", harnessDocSchema);
};
