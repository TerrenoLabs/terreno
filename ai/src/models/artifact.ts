import {
  APIError,
  createdUpdatedPlugin,
  findExactlyOne,
  findOneOrNone,
  isDeletedPlugin,
} from "@terreno/api";
import mongoose from "mongoose";

import {
  ARTIFACT_ACCESS_ROLES,
  ARTIFACT_KINDS,
  ARTIFACT_VISIBILITIES,
  type ArtifactDocument,
  type ArtifactModel,
  type ArtifactSchema,
} from "../types/artifacts";

export const ARTIFACT_NAME_MAX_LENGTH = 120;
export const ARTIFACT_NAME_TAKEN = "That name is already taken";

/** Names compare case-insensitively; queries that check names must pass the same collation. */
export const ARTIFACT_NAME_COLLATION = {locale: "en", strength: 2} as const;

/** The scope names are unique in: the org when there is one, else the owner's personal library. */
export const artifactScopeKey = ({
  organizationId,
  ownerId,
}: {
  organizationId?: mongoose.Types.ObjectId | string | null;
  ownerId: mongoose.Types.ObjectId | string;
}): string => (organizationId ? `org:${String(organizationId)}` : `user:${String(ownerId)}`);

const artifactAccessSchema = new mongoose.Schema(
  {
    role: {
      description: "What the listed user may do: viewer reads, editor also renames and revises",
      enum: ARTIFACT_ACCESS_ROLES,
      required: true,
      type: String,
    },
    userId: {
      description: "The user this entry grants access to",
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
  },
  {_id: false, strict: "throw"}
);

const templateVariableSchema = new mongoose.Schema(
  {
    default: {
      description: "Value used when a render gives none",
      type: String,
    },
    kind: {
      description: "What the variable fills: text, color, image, or character",
      enum: ["text", "color", "image", "character"],
      required: true,
      type: String,
    },
    label: {
      description: "Human-readable label for the variable's form field",
      required: true,
      type: String,
    },
    name: {
      description: "Variable name used in {{name}} placeholders and data-var markers",
      required: true,
      type: String,
    },
  },
  {_id: false, strict: "throw"}
);

const artifactSchema: ArtifactSchema = new mongoose.Schema<ArtifactDocument, ArtifactModel>(
  {
    access: {
      default: [],
      description: "Users granted access beyond visibility; changed only through the share action",
      type: [artifactAccessSchema],
    },
    appearance: {
      description:
        "What a character looks like, added to prompts that name it; only meaningful for characters",
      maxlength: 2000,
      trim: true,
      type: String,
    },
    currentVersionId: {
      description: "The latest ArtifactVersion; unset only while the first version is generated",
      ref: "ArtifactVersion",
      type: mongoose.Schema.Types.ObjectId,
    },
    description: {
      description: "Optional note on what the artifact is for",
      maxlength: 2000,
      trim: true,
      type: String,
    },
    kind: {
      description: "What the artifact is: image, design, template, or character",
      enum: ARTIFACT_KINDS,
      required: true,
      type: String,
    },
    name: {
      description: "Name, unique per scope and kind (case-insensitive)",
      maxlength: ARTIFACT_NAME_MAX_LENGTH,
      minlength: 1,
      required: true,
      trim: true,
      type: String,
    },
    organizationId: {
      default: null,
      description: "Workspace (organization) the artifact belongs to; null for a personal artifact",
      ref: "Organization",
      type: mongoose.Schema.Types.ObjectId,
    },
    ownerId: {
      description: "The user who created the artifact",
      index: true,
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
    scopeKey: {
      description:
        "Name-uniqueness scope: org:<organizationId> or user:<ownerId>; derived on validate",
      // Always required, but as a function so request validation lets callers omit it: the
      // pre("validate") hook fills it in.
      required: (): boolean => true,
      type: String,
    },
    sourceTemplateId: {
      description: "The template a rendered design came from; only set on rendered designs",
      ref: "Artifact",
      type: mongoose.Schema.Types.ObjectId,
    },
    values: {
      description:
        "Values a rendered design was filled with, by variable name; character values are names",
      of: String,
      type: Map,
    },
    variables: {
      default: undefined,
      description: "Variables a template declares, read from its current SVG; only for templates",
      type: [templateVariableSchema],
    },
    visibility: {
      default: "restricted",
      description: "workspace: every member of the org can view; restricted: only listed users",
      enum: ARTIFACT_VISIBILITIES,
      type: String,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

artifactSchema.plugin(createdUpdatedPlugin);
artifactSchema.plugin(isDeletedPlugin);
artifactSchema.plugin(findOneOrNone);
artifactSchema.plugin(findExactlyOne);

// Backs the name check against concurrent creates; deleted artifacts free their name.
artifactSchema.index(
  {kind: 1, name: 1, scopeKey: 1},
  {
    collation: ARTIFACT_NAME_COLLATION,
    partialFilterExpression: {deleted: false},
    unique: true,
  }
);

// Back the list filter: workspace-visible artifacts in an org, and artifacts shared with a user.
artifactSchema.index({organizationId: 1, visibility: 1});
artifactSchema.index({"access.userId": 1});

artifactSchema.pre("validate", function (this: ArtifactDocument) {
  if (this.ownerId) {
    this.scopeKey = artifactScopeKey({
      organizationId: this.organizationId,
      ownerId: this.ownerId,
    });
  }
});

// A create that raced past the name check hits the unique index; report it like the check does.
artifactSchema.post("save", (error: unknown, _doc: unknown, next: (err?: Error) => void): void => {
  if ((error as {code?: number} | undefined)?.code === 11000) {
    next(new APIError({status: 409, title: ARTIFACT_NAME_TAKEN}));
    return;
  }
  next(error as Error);
});

export const Artifact = mongoose.model<ArtifactDocument, ArtifactModel>("Artifact", artifactSchema);
