/**
 * Studio keeps up with new artifacts without a page reload: one the chat saves shows while the user
 * is still chatting, and one saved elsewhere shows while Studio stays open. The chat stream is
 * mocked (no model call); the artifact it reports is seeded.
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
import {openStudio} from "./helpers/studioUi";

test.describe("Studio refresh", () => {
  let user: ArtifactUser;
  let artifact: SeededArtifact | undefined;

  const saveTemplate = async (): Promise<SeededArtifact> => {
    artifact = await seedArtifact({
      kind: "template",
      name: "Event flyer",
      owner: user,
      variables: [{kind: "text", label: "Headline", name: "headline"}],
      versions: [{svg: textSvg("{{headline}}")}],
    });
    return artifact;
  };

  test.beforeEach(async ({page}) => {
    user = await createArtifactUser("refresh");
    await loginAs(page, user);
    await openStudio(page);
    await expect(page.getByTestId("studio-empty")).toBeVisible();
  });

  test.afterEach(async () => {
    await artifact?.remove();
    artifact = undefined;
    await clearArtifactsOwnedBy(user);
  });

  test("a template made in the chat appears in the open Studio panel", async ({page}) => {
    await page.route("**/gpt/prompt", async (route) => {
      const saved = await saveTemplate();
      const events = [
        {
          artifact: {
            artifactId: saved.id,
            kind: "template",
            name: "Event flyer",
            versionId: saved.versionIds[0],
          },
        },
        {text: "Saved your template."},
        {done: true},
      ];
      await route.fulfill({
        body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        contentType: "text/event-stream",
      });
    });
    await page.getByTestId("gpt-input").fill("make a template");
    await page.getByTestId("gpt-submit").click();
    await expect(page.getByText("Saved your template.")).toBeVisible();

    await expect(page.getByTestId(`studio-artifact-${artifact?.id}`)).toBeVisible({timeout: 5000});
    await page.getByTestId(`studio-artifact-${artifact?.id}`).click();
    await expect(page.getByTestId("studio-render-var-headline")).toBeVisible();
  });

  test("an artifact saved elsewhere appears while Studio stays open", async ({page}) => {
    const saved = await saveTemplate();
    await expect(page.getByTestId(`studio-artifact-${saved.id}`)).toBeVisible({timeout: 25_000});
  });
});
