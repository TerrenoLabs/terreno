import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "@terreno/api";
import type mongoose from "mongoose";

/** Every artifact kind. `template` and `character` are stored now and generated from T6 on. */
export const ARTIFACT_KINDS = ["image", "design", "template", "character"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Who can see an artifact without an access entry. */
export const ARTIFACT_VISIBILITIES = ["workspace", "restricted"] as const;

export type ArtifactVisibility = (typeof ARTIFACT_VISIBILITIES)[number];

/** Roles an access entry can grant. Ownership is never granted through the list. */
export const ARTIFACT_ACCESS_ROLES = ["viewer", "editor"] as const;

export type ArtifactAccessRole = (typeof ARTIFACT_ACCESS_ROLES)[number];

/** What a user may do with an artifact, from least to most. */
export const ARTIFACT_ROLES = ["none", "viewer", "editor", "owner"] as const;

export type ArtifactRole = (typeof ARTIFACT_ROLES)[number];

/** One entry of an artifact's access list. */
export interface ArtifactAccessEntry {
  role: ArtifactAccessRole;
  userId: mongoose.Types.ObjectId;
}

/** An access entry as clients see it, with the user's email filled in. */
export interface ArtifactAccessResponse {
  email: string;
  role: ArtifactAccessRole;
  userId: string;
}

// Artifact

// biome-ignore lint/complexity/noBannedTypes: No methods.
type ArtifactMethods = {};

interface ArtifactStatics
  extends FindExactlyOnePlugin<ArtifactDocument>,
    FindOneOrNonePlugin<ArtifactDocument> {}

export interface ArtifactModel
  extends mongoose.Model<ArtifactDocument, object, ArtifactMethods>,
    ArtifactStatics {}

export type ArtifactSchema = mongoose.Schema<ArtifactDocument, ArtifactModel, ArtifactMethods>;

export interface ArtifactDocument
  extends mongoose.Document<mongoose.Types.ObjectId>,
    ArtifactMethods {
  _id: mongoose.Types.ObjectId;
  access: ArtifactAccessEntry[];
  /** What a character looks like; only meaningful for `kind: "character"`. */
  appearance?: string;
  created: Date;
  currentVersionId?: mongoose.Types.ObjectId;
  deleted: boolean;
  description?: string;
  kind: ArtifactKind;
  name: string;
  organizationId: mongoose.Types.ObjectId | null;
  ownerId: mongoose.Types.ObjectId;
  /** Name-uniqueness scope: `org:<organizationId>` or `user:<ownerId>`; set on validate. */
  scopeKey: string;
  updated: Date;
  visibility: ArtifactVisibility;
}

// ArtifactVersion

// biome-ignore lint/complexity/noBannedTypes: No methods.
type ArtifactVersionMethods = {};

interface ArtifactVersionStatics
  extends FindExactlyOnePlugin<ArtifactVersionDocument>,
    FindOneOrNonePlugin<ArtifactVersionDocument> {}

export interface ArtifactVersionModel
  extends mongoose.Model<ArtifactVersionDocument, object, ArtifactVersionMethods>,
    ArtifactVersionStatics {}

export type ArtifactVersionSchema = mongoose.Schema<
  ArtifactVersionDocument,
  ArtifactVersionModel,
  ArtifactVersionMethods
>;

export interface ArtifactVersionDocument
  extends mongoose.Document<mongoose.Types.ObjectId>,
    ArtifactVersionMethods {
  _id: mongoose.Types.ObjectId;
  artifactId: mongoose.Types.ObjectId;
  created: Date;
  createdBy: mongoose.Types.ObjectId;
  deleted: boolean;
  /** Storage key of the raster bytes; never sent to clients. */
  gcsKey?: string;
  /** Model id that made the version; named `aiModel` because `model` is a Document method. */
  aiModel: string;
  mimeType: string;
  prompt: string;
  svg?: string;
  updated: Date;
  version: number;
}

/** The current version as clients see it; `displayUrl` is signed per response. */
export interface ArtifactVersionResponse {
  _id: string;
  displayUrl?: string;
  mimeType: string;
  model: string;
  prompt: string;
  version: number;
}

export interface ArtifactResponse {
  _id: string;
  access: ArtifactAccessResponse[];
  currentVersion: ArtifactVersionResponse | null;
  description?: string;
  kind: ArtifactKind;
  name: string;
  organizationId: string | null;
  ownerId: string;
  visibility: ArtifactVisibility;
}
