/**
 * E3: in Studio, opening a template, filling its variables and pressing Render creates a new
 * design artifact whose SVG shows the entered text. The template is seeded; Render is a server
 * call with no model.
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
import {openStudio, pickFilter} from "./helpers/studioUi";

test.describe("Studio templates", () => {
  let user: ArtifactUser;
  let template: SeededArtifact;

  test.beforeEach(async ({page}) => {
    user = await createArtifactUser("template");
    template = await seedArtifact({
      kind: "template",
      name: "Event flyer",
      owner: user,
      variables: [{kind: "text", label: "Headline", name: "headline"}],
      // Render re-reads the variables from the SVG's template metadata, so the seed declares them.
      versions: [
        {
          svg: textSvg("{{headline}}").replace(
            "<rect",
            '<metadata data-terreno-template="">{"variables": [{"name": "headline", "label": "Headline", "kind": "text"}]}</metadata><rect'
          ),
        },
      ],
    });
    await loginAs(page, user);
    await openStudio(page);
  });

  test.afterEach(async () => {
    await template.remove();
    await clearArtifactsOwnedBy(user);
  });

  test("filling the variables and pressing Render creates a design showing the text", async ({
    page,
  }) => {
    await pickFilter(page, "Templates");
    await page.getByTestId(`studio-artifact-${template.id}`).click();

    // The open item replaces the list, inside the panel, and its preview file loads.
    await expect(page.getByTestId(`studio-artifact-${template.id}`)).toBeHidden();
    await expect(
      page.getByTestId("gpt-artifact-panel").getByLabel("Close", {exact: true})
    ).toBeInViewport({ratio: 1});
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.images].some(
            (image) => image.alt === "Event flyer" && image.naturalWidth > 0
          )
        )
      )
      .toBe(true);

    await page.getByTestId("studio-render-var-headline").fill("Springsale");
    const renderedName = page.getByTestId("studio-render-name");
    if (await renderedName.count()) {
      await renderedName.fill("Spring flyer");
    }
    await page.getByText("Render", {exact: true}).click();

    await expect(page.getByTestId("artifact-viewer-svg").locator("img")).toHaveAttribute(
      "src",
      /Springsale/
    );
    await page.getByTestId("gpt-artifact-panel").getByLabel("Close", {exact: true}).click();
    await pickFilter(page, "Designs");
    await expect(page.locator('[data-testid^="studio-artifact-"]')).toHaveCount(1);
  });
});
