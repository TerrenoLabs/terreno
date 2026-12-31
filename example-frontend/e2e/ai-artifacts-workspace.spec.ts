/**
 * E5: org O has members A and B and outsider C. A's workspace-visible artifact in O shows in B's
 * Studio with O picked, and not in C's. After A restricts it, B no longer sees it. Everything is
 * seeded per run (new users, a new org), so nothing is shared with other specs.
 */
import {expect, test} from "./fixtures/test";
import {loginAs} from "./helpers/login";
import {
  type ArtifactUser,
  clearArtifactsOwnedBy,
  createArtifactUser,
  createOrganizationWithMembers,
  type SeededArtifact,
  type SeededOrganization,
  seedArtifact,
  shareArtifactAs,
  textSvg,
} from "./helpers/seedArtifacts";
import {openStudio, pickWorkspace} from "./helpers/studioUi";

test.describe("Studio workspaces", () => {
  // The budget covers seeding three users and an org in beforeEach, then two browser sign-ins.
  test.describe.configure({timeout: 180_000});

  let a: ArtifactUser;
  let b: ArtifactUser;
  let c: ArtifactUser;
  let org: SeededOrganization;
  let artifact: SeededArtifact;
  const orgName = `E2E Studio Org ${Date.now()}`;

  test.beforeEach(async () => {
    [a, b, c] = await Promise.all([
      createArtifactUser("ws-a"),
      createArtifactUser("ws-b"),
      createArtifactUser("ws-c"),
    ]);
    org = await createOrganizationWithMembers({
      members: [
        {roleName: "member", user: a},
        {roleName: "member", user: b},
      ],
      name: orgName,
    });
    artifact = await seedArtifact({
      kind: "design",
      name: "Org banner",
      organizationId: org.orgId,
      owner: a,
      versions: [{svg: textSvg("Banner")}],
      visibility: "workspace",
    });
  });

  test.afterEach(async () => {
    await org.remove();
    await Promise.all([a, b, c].map((user) => clearArtifactsOwnedBy(user)));
  });

  test("a member sees the workspace artifact, an outsider does not, and restricting hides it", async ({
    browser,
  }) => {
    const row = (page: import("@playwright/test").Page) =>
      page.getByTestId(`studio-artifact-${artifact.id}`);

    const pageB = await (await browser.newContext()).newPage();
    await loginAs(pageB, b);
    await openStudio(pageB);
    await pickWorkspace(pageB, orgName);
    await expect(row(pageB)).toBeVisible();

    // An open artifact closes with its workspace.
    await row(pageB).click();
    await expect(pageB.getByTestId("gpt-artifact-panel")).toBeVisible();
    await pickWorkspace(pageB, "Personal");
    await expect(pageB.getByTestId("gpt-artifact-panel")).toBeHidden();
    await expect(pageB.getByTestId("studio-empty")).toBeVisible();
    await pickWorkspace(pageB, orgName);
    await expect(row(pageB)).toBeVisible();

    const pageC = await (await browser.newContext()).newPage();
    await loginAs(pageC, c);
    await openStudio(pageC);
    await pageC.getByTestId("ai-workspace-picker").click();
    await expect(pageC.getByText(orgName, {exact: true})).toHaveCount(0);
    await expect(row(pageC)).toHaveCount(0);

    await shareArtifactAs({
      access: [],
      artifactId: artifact.id,
      organizationId: org.orgId,
      user: a,
      visibility: "restricted",
    });
    await openStudio(pageB);
    await expect(pageB.getByText("No artifacts yet")).toBeVisible();
    await expect(row(pageB)).toHaveCount(0);

    await pageB.context().close();
    await pageC.context().close();
  });
});
