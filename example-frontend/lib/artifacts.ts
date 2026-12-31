/**
 * Turns artifact API responses into what `ArtifactViewer` and `GPTChat` show.
 *
 * The OpenAPI types for `GET /gpt/artifacts` and `GET /gpt/artifacts/:id` describe the stored
 * model, but those routes answer through the artifact serializer (with `currentVersion` and
 * access emails), the same shape the share, render and revise actions document. So responses are
 * read as `ArtifactResponse`.
 */
import type {
  ArtifactViewerArtifact,
  ArtifactViewerRole,
  ArtifactViewerVersion,
  GPTChatResolvedArtifact,
} from "@terreno/ui";

import type {ArtifactsShareRes, ArtifactsVersionsRes} from "@/store/apiSdk";

/** An artifact as the artifact routes serialize it. */
export type ArtifactResponse = ArtifactsShareRes;

export type ArtifactKind = ArtifactResponse["kind"];

/** Server error text, or a fallback when the request never reached the server. */
export const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * The caller's role, derived on the client because the API does not return it: the owner, an
 * editor on the access list, else a viewer (anyone who can read it). Org admins also manage
 * artifacts on the server; here they see the viewer's actions unless they own the artifact.
 */
const artifactRoleFor = ({
  artifact,
  userId,
}: {
  artifact: Pick<ArtifactResponse, "access" | "ownerId">;
  userId?: string;
}): ArtifactViewerRole => {
  if (!userId) {
    return "viewer";
  }
  if (artifact.ownerId === userId) {
    return "owner";
  }
  const entry = (artifact.access ?? []).find((access) => access.userId === userId);
  return entry?.role === "editor" ? "editor" : "viewer";
};

const toViewerVersion = (
  version: NonNullable<ArtifactResponse["currentVersion"]>
): ArtifactViewerVersion => ({
  _id: version._id,
  ...(version.displayUrl ? {displayUrl: version.displayUrl} : {}),
  mimeType: version.mimeType,
  ...(version.svg ? {svg: version.svg} : {}),
  version: version.version,
});

/** The viewer's artifact. `workspaceName` labels workspace-visible artifacts. */
const toViewerArtifact = ({
  artifact,
  workspaceName,
}: {
  artifact: ArtifactResponse;
  workspaceName?: string;
}): ArtifactViewerArtifact => ({
  _id: artifact._id,
  access: (artifact.access ?? []).map((entry) => ({
    email: entry.email,
    role: entry.role,
    userId: entry.userId,
  })),
  ...(artifact.currentVersion ? {currentVersion: toViewerVersion(artifact.currentVersion)} : {}),
  kind: artifact.kind,
  name: artifact.name,
  organizationId: artifact.organizationId,
  visibility: artifact.visibility,
  ...(workspaceName ? {workspaceName} : {}),
});

/** Versions oldest first, as the viewer's strip lists them (the API sends newest first). */
const toViewerVersions = (versions: ArtifactsVersionsRes | undefined): ArtifactViewerVersion[] =>
  [...(versions ?? [])].sort((a, b) => a.version - b.version).map(toViewerVersion);

/** Everything `GPTChat`'s `resolveArtifact` returns for one artifact. */
export const toResolvedArtifact = ({
  artifact,
  userId,
  versions,
  workspaceName,
}: {
  artifact: ArtifactResponse;
  userId?: string;
  versions: ArtifactsVersionsRes | undefined;
  workspaceName?: string;
}): GPTChatResolvedArtifact => ({
  artifact: toViewerArtifact({artifact, workspaceName}),
  role: artifactRoleFor({artifact, userId}),
  versions: toViewerVersions(versions),
});
