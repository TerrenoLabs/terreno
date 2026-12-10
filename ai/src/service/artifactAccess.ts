import {APIError, getOrgContext, Membership} from "@terreno/api";
import mongoose from "mongoose";

import type {
  ArtifactAccessEntry,
  ArtifactAccessResponse,
  ArtifactAccessRole,
  ArtifactDocument,
  ArtifactRole,
  ArtifactVisibility,
} from "../types/artifacts";

/** One generic message for every share failure, so responses never reveal registered emails. */
export const ARTIFACT_SHARE_ERROR = "Couldn't share with that email";

const ROLE_RANK: Record<ArtifactRole, number> = {editor: 2, none: 0, owner: 3, viewer: 1};

/** Emails compare case-insensitively, the same as artifact names. */
const EMAIL_COLLATION = {locale: "en", strength: 2} as const;

/** The parts of a signed-in user that access decisions read. */
export interface ArtifactAccessUser {
  _id?: mongoose.Types.ObjectId | string;
  admin?: boolean;
  id?: string;
}

/** The parts of an artifact that access decisions read. */
export type ArtifactAccessTarget = Pick<
  ArtifactDocument,
  "access" | "organizationId" | "ownerId" | "visibility"
>;

interface UserEmailRow {
  _id: mongoose.Types.ObjectId;
  email?: string;
}

const userIdOf = (user: ArtifactAccessUser | null | undefined): string | undefined => {
  const raw = user?._id ?? user?.id;
  return raw ? String(raw) : undefined;
};

const userModel = (): mongoose.Model<UserEmailRow> => mongoose.model<UserEmailRow>("User");

/** True when `role` grants at least `minimum`. */
export const hasArtifactRole = (role: ArtifactRole, minimum: ArtifactRole): boolean =>
  ROLE_RANK[role] >= ROLE_RANK[minimum];

/**
 * What `user` may do with `artifact`: `owner` for the owner, superadmins (`admin: true`) and
 * org admins of the artifact's org; the listed role for an access entry; `viewer` for an active
 * org member when the artifact is workspace-visible; otherwise `none`. Routes, the list filter
 * and chat tools all use this so they agree.
 */
export const resolveArtifactRole = async ({
  artifact,
  user,
}: {
  artifact: ArtifactAccessTarget;
  user: ArtifactAccessUser | null | undefined;
}): Promise<ArtifactRole> => {
  const userId = userIdOf(user);
  if (!userId) {
    return "none";
  }
  if (user?.admin === true || String(artifact.ownerId) === userId) {
    return "owner";
  }
  const entry = (artifact.access ?? []).find((item) => String(item.userId) === userId);
  if (!artifact.organizationId) {
    return entry?.role ?? "none";
  }
  const membership = await Membership.findOneOrNone({
    organizationId: artifact.organizationId,
    status: "active",
    userId: new mongoose.Types.ObjectId(userId),
  });
  if (membership?.roleName === "org-admin") {
    return "owner";
  }
  // On an org artifact, access entries and workspace visibility count only for active members.
  if (!membership) {
    return "none";
  }
  if (entry) {
    return entry.role;
  }
  if (artifact.visibility === "workspace") {
    return "viewer";
  }
  return "none";
};

/**
 * Mongo filter for the artifacts list: the request's org (or personal artifacts without an org
 * context), narrowed to artifacts where the caller's role is not `none`.
 */
export const artifactListFilter = (
  user: ArtifactAccessUser | null | undefined
): Record<string, unknown> | null => {
  const userId = userIdOf(user);
  if (!userId) {
    return null;
  }
  const me = new mongoose.Types.ObjectId(userId);
  const context = getOrgContext();
  const organizationId = context?.organization?._id;
  if (!organizationId) {
    return {$or: [{ownerId: me}, {"access.userId": me}], organizationId: null};
  }
  const isOrgAdmin =
    user?.admin === true ||
    (context?.membership?.roleName === "org-admin" &&
      context.membership.status === "active" &&
      String(context.membership.userId) === userId);
  if (isOrgAdmin) {
    return {organizationId};
  }
  return {
    $or: [{visibility: "workspace"}, {ownerId: me}, {"access.userId": me}],
    organizationId,
  };
};

/**
 * Turns requested `{email, role}` pairs into access entries. Every email must belong to a user,
 * and on an org artifact to an active member of that org; any failure is the same 400 (D7).
 */
export const resolveShareEntries = async ({
  access,
  organizationId,
  ownerId,
}: {
  access: {email: string; role: ArtifactAccessRole}[];
  organizationId: mongoose.Types.ObjectId | null;
  ownerId: mongoose.Types.ObjectId;
}): Promise<ArtifactAccessEntry[]> => {
  if (access.length === 0) {
    return [];
  }
  const emails = [...new Set(access.map((item) => item.email.trim().toLowerCase()))];
  const users = await userModel()
    .find({email: {$in: emails}}, {_id: 1, email: 1})
    .collation(EMAIL_COLLATION)
    .lean<UserEmailRow[]>();
  const idsByEmail = new Map(
    users
      .filter((row) => row.email)
      .map((row) => [String(row.email).toLowerCase(), row._id] as const)
  );
  if (emails.some((email) => !idsByEmail.has(email))) {
    throw new APIError({status: 400, title: ARTIFACT_SHARE_ERROR});
  }
  if (organizationId) {
    const memberships = await Membership.find({
      organizationId,
      status: "active",
      userId: {$in: [...idsByEmail.values()]},
    });
    const memberIds = new Set(memberships.map((row) => String(row.userId)));
    if ([...idsByEmail.values()].some((id) => !memberIds.has(String(id)))) {
      throw new APIError({status: 400, title: ARTIFACT_SHARE_ERROR});
    }
  }
  // One entry per user; a repeated email keeps its last role. The owner already has full access,
  // so an entry naming them is dropped.
  const entries = new Map<string, ArtifactAccessEntry>();
  for (const item of access) {
    const userId = idsByEmail.get(item.email.trim().toLowerCase());
    if (userId && String(userId) !== String(ownerId)) {
      entries.set(String(userId), {role: item.role, userId});
    }
  }
  return [...entries.values()];
};

/** Applies a share request to an artifact and saves it. */
export const shareArtifact = async ({
  access,
  artifact,
  visibility,
}: {
  access: {email: string; role: ArtifactAccessRole}[];
  artifact: ArtifactDocument;
  visibility?: ArtifactVisibility;
}): Promise<ArtifactDocument> => {
  const entries = await resolveShareEntries({
    access,
    organizationId: artifact.organizationId,
    ownerId: artifact.ownerId,
  });
  artifact.set("access", entries);
  if (visibility) {
    artifact.visibility = visibility;
  }
  await artifact.save();
  return artifact;
};

/** Access lists for many artifacts with emails filled in from users, in one query. */
export const loadAccessResponses = async (
  artifacts: Pick<ArtifactDocument, "access">[]
): Promise<ArtifactAccessResponse[][]> => {
  const userIds = [
    ...new Set(
      artifacts.flatMap((artifact) => (artifact.access ?? []).map((e) => String(e.userId)))
    ),
  ];
  const users = userIds.length
    ? await userModel()
        .find({_id: {$in: userIds.map((id) => new mongoose.Types.ObjectId(id))}}, {email: 1})
        .lean<UserEmailRow[]>()
    : [];
  const emailsById = new Map(users.map((row) => [String(row._id), row.email ?? ""]));
  return artifacts.map((artifact) =>
    (artifact.access ?? []).map((entry) => ({
      email: emailsById.get(String(entry.userId)) ?? "",
      role: entry.role,
      userId: String(entry.userId),
    }))
  );
};
