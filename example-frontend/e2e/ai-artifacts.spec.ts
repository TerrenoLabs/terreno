/**
 * E1: an assistant reply with an artifact shows a card; tapping it opens the side panel with the
 * image and a version strip, and picking v1 swaps the image. The artifact and the saved chat are
 * seeded (no model call); the chat reaches the app over sync.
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

test.describe("AI artifacts in chat", () => {
  let user: ArtifactUser;
  let artifact: SeededArtifact;
  let history: SeededHistory;
  const chatTitle = `Poster chat ${Date.now()}`;

  test.beforeEach(async ({page}) => {
    user = await createArtifactUser("chat");
    artifact = await seedArtifact({
      kind: "design",
      name: "Bake sale poster",
      owner: user,
      versions: [{svg: textSvg("Alpha")}, {svg: textSvg("Bravo")}],
    });
    history = await seedGptHistory({
      prompts: [
        {content: [], text: "Make a bake sale poster", type: "user"},
        {
          content: [
            {
              artifactId: artifact.id,
              kind: "design",
              mimeType: "image/svg+xml",
              name: "Bake sale poster",
              type: "artifact",
              // No `version`: stored chat content parts keep only versionId (strict schema → 400).
              versionId: artifact.versionIds[1],
            },
          ],
          text: "Here is your poster.",
          type: "assistant",
        },
      ],
      title: chatTitle,
      user,
    });
    await loginAs(page, user);
    await page.goto("/ai");
    await page.getByLabel(`Select chat: ${chatTitle}`).click();
  });

  test.afterEach(async () => {
    await history.remove();
    await artifact.remove();
    await clearArtifactsOwnedBy(user);
  });

  test("tapping the artifact card opens the side panel and v1 swaps the image", async ({page}) => {
    const card = page.getByTestId(`gpt-artifact-card-${artifact.id}`);
    await expect(card).toBeVisible();
    await card.click();

    await expect(page.getByTestId("gpt-artifact-panel")).toBeVisible();
    const image = page.getByTestId("artifact-viewer-svg").locator("img");
    await expect(image).toHaveAttribute("src", /Bravo/);

    await expect(page.getByTestId("artifact-viewer-version-1")).toBeVisible();
    await expect(page.getByTestId("artifact-viewer-version-2")).toBeVisible();
    await page.getByTestId("artifact-viewer-version-1").click();

    await expect(image).toHaveAttribute("src", /Alpha/);
    await expect(image).not.toHaveAttribute("src", /Bravo/);
  });
});
