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
import {Linking, Platform} from "react-native";

import type {ArtifactsShareRes, ArtifactsVersionsRes} from "@/store/apiSdk";

/** An artifact as the artifact routes serialize it. */
export type ArtifactResponse = ArtifactsShareRes;

export type ArtifactKind = ArtifactResponse["kind"];

/**
 * The caller's role, derived on the client because the API does not return it: the owner, an
 * editor on the access list, else a viewer (anyone who can read it). Org admins also manage
 * artifacts on the server; here they see the viewer's actions unless they own the artifact.
 */
export const artifactRoleFor = ({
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
export const toViewerArtifact = ({
  artifact,
  templateName,
  workspaceName,
}: {
  artifact: ArtifactResponse;
  templateName?: string;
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
  ...(templateName ? {templateName} : {}),
  visibility: artifact.visibility,
  ...(workspaceName ? {workspaceName} : {}),
});

/** Versions oldest first, as the viewer's strip lists them (the API sends newest first). */
export const toViewerVersions = (
  versions: ArtifactsVersionsRes | undefined
): ArtifactViewerVersion[] =>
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

const SVG_MIME_TYPE = "image/svg+xml";

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp",
};

/** A URL for a version's file: its signed URL, or the SVG markup as a data URL. */
export const artifactVersionUrl = (version: ArtifactViewerVersion): string | undefined => {
  if (version.displayUrl) {
    return version.displayUrl;
  }
  if (version.mimeType === SVG_MIME_TYPE && version.svg) {
    return `data:${SVG_MIME_TYPE};charset=utf-8,${encodeURIComponent(version.svg)}`;
  }
  return undefined;
};

/** Saves a version as `<name>-v<n>.<ext>` on web, or opens its file on native. */
export const downloadArtifactVersion = ({
  name,
  version,
}: {
  name: string;
  version: ArtifactViewerVersion;
}): void => {
  const url = artifactVersionUrl(version);
  if (!url) {
    console.warn("This artifact version has no file to download", version._id);
    return;
  }
  const extension = EXTENSIONS[version.mimeType] ?? "bin";
  const filename = `${name.replace(/[^a-zA-Z0-9._-]+/g, "-")}-v${version.version}.${extension}`;
  // Browsers refuse to open data: URLs in a tab, so web saves through a download link.
  if (Platform.OS === "web" && typeof document !== "undefined") {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return;
  }
  Linking.openURL(url).catch((error: unknown) => {
    console.warn("Failed to open artifact", error);
  });
};
