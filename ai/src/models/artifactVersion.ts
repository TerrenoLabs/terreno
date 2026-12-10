import {createdUpdatedPlugin, findExactlyOne, findOneOrNone, isDeletedPlugin} from "@terreno/api";
import mongoose from "mongoose";

import type {
  ArtifactVersionDocument,
  ArtifactVersionModel,
  ArtifactVersionSchema,
} from "../types/artifacts";

const artifactVersionSchema: ArtifactVersionSchema = new mongoose.Schema<
  ArtifactVersionDocument,
  ArtifactVersionModel
>(
  {
    aiModel: {
      description: "Id of the model that produced this version",
      required: true,
      type: String,
    },
    artifactId: {
      description: "The artifact this version belongs to",
      ref: "Artifact",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
    characterIds: {
      default: [],
      description: "Characters whose reference images and appearance went into this version",
      type: [{ref: "Artifact", type: mongoose.Schema.Types.ObjectId}],
    },
    createdBy: {
      description: "The user whose request produced this version; counts toward their hourly cap",
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
    gcsKey: {
      description: "Storage key of the raster bytes; never sent to clients",
      type: String,
    },
    mimeType: {
      description: "MIME type of the version's content, such as image/png or image/svg+xml",
      required: true,
      type: String,
    },
    modelCalls: {
      description:
        "Paid model calls that produced this version (0 for renders and provided SVG); unset counts as 1",
      min: 0,
      type: Number,
    },
    prompt: {
      description: "The prompt that produced this version",
      maxlength: 4000,
      required: true,
      type: String,
    },
    sourceTemplateId: {
      description: "The template this version was rendered from, when it was rendered",
      ref: "Artifact",
      type: mongoose.Schema.Types.ObjectId,
    },
    svg: {
      description: "SVG markup, for versions that are vector rather than raster",
      type: String,
    },
    version: {
      description: "Version number, starting at 1 and increasing by one per change",
      min: 1,
      required: true,
      type: Number,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

artifactVersionSchema.plugin(createdUpdatedPlugin);
artifactVersionSchema.plugin(isDeletedPlugin);
artifactVersionSchema.plugin(findOneOrNone);
artifactVersionSchema.plugin(findExactlyOne);

// Versions are immutable and numbered once per artifact.
artifactVersionSchema.index({artifactId: 1, version: 1}, {unique: true});
// Backs the per-user hourly generation count.
// biome-ignore assist/source/useSortedKeys: createdBy (equality) must lead created (range)
artifactVersionSchema.index({createdBy: 1, created: -1});

export const ArtifactVersion = mongoose.model<ArtifactVersionDocument, ArtifactVersionModel>(
  "ArtifactVersion",
  artifactVersionSchema
);
