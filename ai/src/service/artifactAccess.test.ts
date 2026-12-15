import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {Membership, Organization} from "@terreno/api";
import mongoose from "mongoose";

import {ensureTestUsers} from "../tests/helpers";
import {resolveArtifactRole} from "./artifactAccess";

const oid = (): mongoose.Types.ObjectId => new mongoose.Types.ObjectId();

interface Person {
  _id: mongoose.Types.ObjectId;
  admin?: boolean;
  id: string;
}

const person = (admin = false): Person => {
  const _id = oid();
  return {_id, admin, id: String(_id)};
};

describe("resolveArtifactRole", () => {
  const owner = person();
  const stranger = person();
  const orgAdmin = person();
  const otherOrgAdmin = person();
  const member = person();
  const listedViewer = person();
  const listedEditor = person();
  const superadmin = person(true);
  let orgId: mongoose.Types.ObjectId;
  let otherOrgId: mongoose.Types.ObjectId;

  beforeAll(async () => {
    await ensureTestUsers();
  });

  beforeEach(async () => {
    await mongoose.connection.collection("organizations").deleteMany({});
    await mongoose.connection.collection("memberships").deleteMany({});
    const org = await Organization.create({name: "Org O", ownerId: owner._id});
    const otherOrg = await Organization.create({name: "Org P", ownerId: owner._id});
    orgId = org._id as mongoose.Types.ObjectId;
    otherOrgId = otherOrg._id as mongoose.Types.ObjectId;
    await Membership.create({organizationId: orgId, roleName: "org-admin", userId: orgAdmin._id});
    await Membership.create({
      organizationId: otherOrgId,
      roleName: "org-admin",
      userId: otherOrgAdmin._id,
    });
    await Membership.create({organizationId: orgId, roleName: "member", userId: owner._id});
    await Membership.create({organizationId: orgId, roleName: "member", userId: member._id});
    await Membership.create({organizationId: orgId, roleName: "member", userId: listedEditor._id});
  });

  const artifact = (overrides: Record<string, unknown> = {}): never =>
    ({
      access: [],
      organizationId: orgId,
      ownerId: owner._id,
      visibility: "restricted",
      ...overrides,
    }) as never;

  const roleOf = async (user: Person | undefined | null, art: never): Promise<string> =>
    await resolveArtifactRole({artifact: art, user: user as never});

  it("owner", async () => {
    expect(await roleOf(owner, artifact())).toBe("owner");
  });

  it("superadmin (admin: true) is owner of any artifact", async () => {
    expect(await roleOf(superadmin, artifact())).toBe("owner");
    expect(await roleOf(superadmin, artifact({organizationId: null}))).toBe("owner");
  });

  it("org admin of the artifact's org is owner", async () => {
    expect(await roleOf(orgAdmin, artifact())).toBe("owner");
  });

  it("an admin of a different org gets none", async () => {
    expect(await roleOf(otherOrgAdmin, artifact())).toBe("none");
    expect(await roleOf(otherOrgAdmin, artifact({visibility: "workspace"}))).toBe("none");
  });

  it("an org admin has no special role on a personal artifact", async () => {
    expect(await roleOf(orgAdmin, artifact({organizationId: null}))).toBe("none");
  });

  it("access entries give the listed role", async () => {
    // Org access entries count only for active members (Roast fix), so listedViewer joins O here.
    await Membership.create({organizationId: orgId, roleName: "member", userId: listedViewer._id});
    const art = artifact({
      access: [
        {role: "viewer", userId: listedViewer._id},
        {role: "editor", userId: listedEditor._id},
      ],
    });
    expect(await roleOf(listedViewer, art)).toBe("viewer");
    expect(await roleOf(listedEditor, art)).toBe("editor");
  });

  it("an access entry on a personal artifact works without any org", async () => {
    const art = artifact({
      access: [{role: "viewer", userId: listedViewer._id}],
      organizationId: null,
    });
    expect(await roleOf(listedViewer, art)).toBe("viewer");
  });

  it("an access entry on an org artifact needs an active membership in that org", async () => {
    const art = artifact({
      access: [{role: "editor", userId: listedEditor._id}],
      visibility: "workspace",
    });
    expect(await roleOf(listedEditor, art)).toBe("editor");
    await Membership.updateOne(
      {organizationId: orgId, userId: listedEditor._id},
      {status: "suspended"}
    );
    expect(await roleOf(listedEditor, art)).toBe("none");
  });

  it("an access entry on an org artifact is none once the membership is deleted", async () => {
    const art = artifact({access: [{role: "editor", userId: listedEditor._id}]});
    await Membership.updateOne({organizationId: orgId, userId: listedEditor._id}, {deleted: true});
    expect(await roleOf(listedEditor, art)).toBe("none");
    await mongoose.connection
      .collection("memberships")
      .deleteMany({organizationId: orgId, userId: listedEditor._id});
    expect(await roleOf(listedEditor, art)).toBe("none");
  });

  it("an access entry for a user who never joined the org is none", async () => {
    const art = artifact({access: [{role: "viewer", userId: listedViewer._id}]});
    expect(await roleOf(listedViewer, art)).toBe("none");
  });

  it("org member on a workspace-visible artifact is viewer", async () => {
    expect(await roleOf(member, artifact({visibility: "workspace"}))).toBe("viewer");
  });

  it("an access entry beats workspace visibility (editor stays editor)", async () => {
    const art = artifact({
      access: [{role: "editor", userId: listedEditor._id}],
      visibility: "workspace",
    });
    expect(await roleOf(listedEditor, art)).toBe("editor");
  });

  it("org member on a restricted artifact with no entry is none", async () => {
    expect(await roleOf(member, artifact({visibility: "restricted"}))).toBe("none");
  });

  it("outsider is none, even on workspace visibility", async () => {
    expect(await roleOf(stranger, artifact())).toBe("none");
    expect(await roleOf(stranger, artifact({visibility: "workspace"}))).toBe("none");
  });

  it("a personal artifact marked workspace is still none to non-owners", async () => {
    expect(await roleOf(member, artifact({organizationId: null, visibility: "workspace"}))).toBe(
      "none"
    );
  });

  it("no user is none", async () => {
    expect(await roleOf(undefined, artifact())).toBe("none");
    expect(await roleOf(null, artifact({visibility: "workspace"}))).toBe("none");
  });
});
