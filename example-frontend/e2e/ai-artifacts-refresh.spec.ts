/**
 * Studio keeps up with new artifacts without a page reload: one the chat saves shows while the user
 * is still chatting, and one saved elsewhere shows while Studio stays open. The chat stream is
 * mocked (no model call); the artifact it reports is seeded.
 */
import {expect, test} from "./fixtures/test";
import {loginAs} from "./helpers/login";
import {
  type ArtifactUser,
  addArtifactVersion,
  clearArtifactsOwnedBy,
  createArtifactUser,
  type SeededArtifact,
  seedArtifact,
  textSvg,
} from "./helpers/seedArtifacts";
import {seedGptHistory} from "./helpers/seedGptHistory";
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

  test("revising the open character in the chat shows the new version in the panel", async ({
    page,
  }) => {
    artifact = await seedArtifact({
      appearance: "Short red hair",
      kind: "character",
      name: "Maya",
      owner: user,
      versions: [{svg: textSvg("RedHair")}],
    });
    const {id} = artifact;
    await page.route("**/gpt/prompt", async (route) => {
      const versionId = await addArtifactVersion({
        appearance: "Short blue hair",
        artifactId: id,
        owner: user,
        svg: textSvg("BlueHair"),
        version: 2,
      });
      const events = [
        {artifact: {artifactId: id, kind: "character", name: "Maya", versionId}},
        {text: "Maya now has blue hair."},
        {done: true},
      ];
      await route.fulfill({
        body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        contentType: "text/event-stream",
      });
    });
    await page.getByTestId(`studio-artifact-${id}`).click({timeout: 25_000});
    const picture = page.getByTestId("artifact-viewer-svg").locator("img");
    await expect(picture).toHaveAttribute("src", /RedHair/);

    await page.getByTestId("artifact-viewer-revise").click();
    await page.getByTestId("gpt-input").fill('Revise "Maya": make the hair blue');
    await page.getByTestId("gpt-submit").click();

    await expect(picture).toHaveAttribute("src", /BlueHair/);
    await expect(page.getByText("Short blue hair")).toBeVisible();
    await expect(page.getByText("Short red hair")).toBeHidden();
    await expect(page.getByTestId("artifact-viewer-version-2")).toBeVisible();
  });

  test("a reply resumed after a reload shows the artifact it saved", async ({page}) => {
    const saved = await saveTemplate();
    await page.route("**/gpt/histories/*/stream**", async (route) => {
      const events = [
        {resumed: true},
        {
          artifact: {
            artifactId: saved.id,
            kind: "template",
            name: "Event flyer",
            versionId: saved.versionIds[0],
          },
        },
        {done: true},
      ];
      await route.fulfill({
        body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        contentType: "text/event-stream",
      });
    });
    const title = `Resume artifact ${Date.now()}`;
    const history = await seedGptHistory({
      prompts: [
        {text: "make a template", type: "user"},
        {status: "streaming", text: "Saved your", type: "assistant"},
      ],
      title,
      user,
    });
    try {
      await page.getByLabel(`Select chat: ${title}`).click();
      const card = page.getByTestId(`gpt-artifact-card-${saved.id}`);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page.getByTestId("studio-render-var-headline")).toBeVisible();
    } finally {
      await history.remove();
    }
  });

  test("an artifact saved elsewhere appears while Studio stays open", async ({page}) => {
    const saved = await saveTemplate();
    await expect(page.getByTestId(`studio-artifact-${saved.id}`)).toBeVisible({timeout: 25_000});
  });
});
