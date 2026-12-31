/**
 * E2: the owner opens Share, adds an email as Editor and saves. A second user with viewer-only
 * access sees no Share or Revise. Artifacts and users are seeded per run.
 */
import {expect, test} from "./fixtures/test";
import {loginAs} from "./helpers/login";
import {
  type ArtifactUser,
  clearArtifactsOwnedBy,
  createArtifactUser,
  type SeededArtifact,
  seedArtifact,
  textSvg,
} from "./helpers/seedArtifacts";
import {type SeededHistory, seedGptHistory} from "./helpers/seedGptHistory";

const openArtifactFromChat = async ({
  artifact,
  page,
  title,
}: {
  artifact: SeededArtifact;
  page: import("@playwright/test").Page;
  title: string;
}): Promise<void> => {
  await page.goto("/ai");
  await page.getByLabel(`Select chat: ${title}`).click();
  await page.getByTestId(`gpt-artifact-card-${artifact.id}`).click();
  await expect(page.getByTestId("artifact-viewer")).toBeVisible();
};

const artifactRow = (artifact: SeededArtifact, name: string): Record<string, unknown>[] => [
  {content: [], text: "Make a logo", type: "user"},
  {
    content: [
      {
        artifactId: artifact.id,
        kind: "design",
        mimeType: "image/svg+xml",
        name,
        type: "artifact",
        // No `version`: stored chat content parts keep only versionId (strict schema → 400).
        versionId: artifact.versionIds[0],
      },
    ],
    text: "Done.",
    type: "assistant",
  },
];

test.describe("Sharing an artifact", () => {
  let owner: ArtifactUser;
  let viewer: ArtifactUser;
  let artifact: SeededArtifact;
  const histories: SeededHistory[] = [];
  const title = `Share chat ${Date.now()}`;

  test.beforeEach(async () => {
    owner = await createArtifactUser("share-owner");
    viewer = await createArtifactUser("share-viewer");
    artifact = await seedArtifact({
      access: [{role: "viewer", userId: viewer.userId}],
      kind: "design",
      name: "Team logo",
      owner,
      versions: [{svg: textSvg("Logo")}],
      visibility: "restricted",
    });
    // Each user's chat is their own; both point at the same artifact.
    histories.push(
      await seedGptHistory({prompts: artifactRow(artifact, "Team logo"), title, user: owner}),
      await seedGptHistory({prompts: artifactRow(artifact, "Team logo"), title, user: viewer})
    );
  });

  test.afterEach(async () => {
    await Promise.all(histories.splice(0).map((history) => history.remove()));
    await artifact.remove();
    await clearArtifactsOwnedBy(owner);
  });

  test("the owner adds an email as Editor and saves", async ({page}) => {
    await loginAs(page, owner);
    await openArtifactFromChat({artifact, page, title});

    await page.getByTestId("artifact-viewer-share").click();
    // The seeded viewer is already listed (as Viewer), and Add refuses a listed email.
    await page.getByTestId(`share-remove-${viewer.email}`).click();
    await page.getByTestId("share-email").fill(viewer.email);
    await page.getByTestId("share-role").click();
    // The picker's own label also reads Editor (the default), so click the open menu's option.
    await page
      .getByText("Editor", {exact: true})
      .locator(':scope:not([data-testid="text_input"])')
      .click();
    await page.getByTestId("share-add").click();
    await expect(page.getByTestId(`share-remove-${viewer.email}`)).toBeVisible();
    await page.getByTestId("share-save").click();

    await expect(page.getByTestId("share-save")).toBeHidden();
    // The server now lists the viewer as an editor.
    await page.getByTestId("artifact-viewer-share").click();
    const entry = page.getByTestId(`share-entry-${viewer.email}`);
    await expect(entry).toBeVisible();
    await expect(entry).toContainText("Editor");
    await expect(entry).not.toContainText("Viewer");
  });

  test("a viewer sees no Share or Revise", async ({page}) => {
    await loginAs(page, viewer);
    await openArtifactFromChat({artifact, page, title});

    await expect(page.getByTestId("artifact-viewer-download")).toBeVisible();
    await expect(page.getByTestId("artifact-viewer-share")).toHaveCount(0);
    await expect(page.getByTestId("artifact-viewer-revise")).toHaveCount(0);
  });
});
