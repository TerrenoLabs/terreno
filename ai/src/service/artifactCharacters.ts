import {APIError} from "@terreno/api";
import type mongoose from "mongoose";

import {ARTIFACT_NAME_COLLATION, Artifact, artifactScopeKey} from "../models/artifact";
import {ArtifactVersion} from "../models/artifactVersion";
import type {ArtifactDocument, ArtifactVersionDocument} from "../types/artifacts";
import {type ArtifactAccessUser, resolveArtifactRole} from "./artifactAccess";
import type {FileStorageService} from "./fileStorage";

/** Reference images per model call (characters plus explicit references), matching `generate_image`. */
export const DEFAULT_MAX_REFERENCES = 4;

// `@Name` or `@"Two Words"`, not preceded by a word character or dot so emails don't match.
const MENTION_PATTERN = /(?<![\p{L}\p{N}_.])@(?:"([^"\n]+)"|([\p{L}\p{N}_]+))/gu;

export interface ResolvedCharacter {
  appearance: string;
  artifactId: string;
  name: string;
  reference: {bytes: Buffer; mimeType: string};
}

export interface ResolveCharactersResult {
  characters: ResolvedCharacter[];
  /** `Characters:\n- Name: appearance` per character, or "" when there are none. */
  promptAddendum: string;
  /** Requested names that match no readable character in scope, as the caller wrote them. */
  unknown: string[];
}

export interface ResolveCharactersOptions {
  /** References the caller already sends; they share `maxReferences` with characters. */
  existingReferenceCount?: number;
  /** Downloads reference bytes; required when any character resolves. */
  fileStorageService?: Pick<FileStorageService, "download">;
  maxReferences?: number;
  names?: string[];
  /** The workspace; null resolves from the user's personal library. */
  organizationId: mongoose.Types.ObjectId | string | null;
  prompt?: string;
  user: ArtifactAccessUser & {_id: mongoose.Types.ObjectId | string};
}

/** Character names mentioned in a prompt as `@Name` or `@"Two Words"`, in order. */
export const parseCharacterMentions = (prompt: string): string[] =>
  [...prompt.matchAll(MENTION_PATTERN)]
    .map((match) => (match[1] ?? match[2] ?? "").trim())
    .filter((name) => name.length > 0);

const nameKey = (name: string): string => name.trim().toLocaleLowerCase("en");

/**
 * Resolves character names (explicit, then `@` mentions) to character artifacts the user can
 * read in the given scope, with their current reference image and appearance text.
 */
export const resolveCharacters = async ({
  existingReferenceCount = 0,
  fileStorageService,
  maxReferences = DEFAULT_MAX_REFERENCES,
  names = [],
  organizationId,
  prompt = "",
  user,
}: ResolveCharactersOptions): Promise<ResolveCharactersResult> => {
  // First-seen order, deduplicated case-insensitively.
  const requested = new Map<string, string>();
  for (const raw of [...names, ...parseCharacterMentions(prompt)]) {
    const name = raw.trim();
    if (name && !requested.has(nameKey(name))) {
      requested.set(nameKey(name), name);
    }
  }
  if (requested.size === 0) {
    return {characters: [], promptAddendum: "", unknown: []};
  }

  const scopeKey = artifactScopeKey({organizationId, ownerId: user._id});
  const candidates = await Artifact.find({
    kind: "character",
    name: {$in: [...requested.values()]},
    scopeKey,
  }).collation(ARTIFACT_NAME_COLLATION);

  const readable = new Map<string, ArtifactDocument>();
  for (const artifact of candidates) {
    const role = await resolveArtifactRole({artifact, user});
    if (role !== "none" && artifact.currentVersionId) {
      readable.set(nameKey(artifact.name), artifact);
    }
  }

  const found: ArtifactDocument[] = [];
  const unknown: string[] = [];
  for (const [key, name] of requested) {
    const artifact = readable.get(key);
    if (artifact) {
      found.push(artifact);
    } else {
      unknown.push(name);
    }
  }

  if (existingReferenceCount + found.length > maxReferences) {
    throw new APIError({status: 400, title: `Too many references (max ${maxReferences})`});
  }
  if (found.length === 0) {
    return {characters: [], promptAddendum: "", unknown};
  }
  if (!fileStorageService) {
    throw new APIError({status: 500, title: "File storage is not configured for characters"});
  }

  const versionIds = found.flatMap((artifact) =>
    artifact.currentVersionId ? [artifact.currentVersionId] : []
  );
  const versions = await ArtifactVersion.find({_id: {$in: versionIds}});
  const versionsById = new Map<string, ArtifactVersionDocument>(
    versions.map((version) => [String(version._id), version])
  );

  const characters = await Promise.all(
    found.map(async (artifact): Promise<ResolvedCharacter> => {
      const version = versionsById.get(String(artifact.currentVersionId));
      if (!version?.gcsKey) {
        throw new APIError({
          status: 500,
          title: `Character ${artifact.name} has no reference image`,
        });
      }
      const bytes = await fileStorageService.download(version.gcsKey);
      return {
        appearance: artifact.appearance ?? "",
        artifactId: String(artifact._id),
        name: artifact.name,
        reference: {bytes, mimeType: version.mimeType},
      };
    })
  );

  const promptAddendum = [
    "Characters:",
    ...characters.map((character) => `- ${character.name}: ${character.appearance}`),
  ].join("\n");

  return {characters, promptAddendum, unknown};
};
