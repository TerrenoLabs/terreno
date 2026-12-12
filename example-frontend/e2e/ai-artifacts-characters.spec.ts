/**
 * E4: Studio lists a seeded character by name under Characters, and its viewer shows the
 * appearance text.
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

test.describe("Studio characters", () => {
  let user: ArtifactUser;
  let character: SeededArtifact;
  const appearance = "Tall, red scarf, round glasses";

  test.beforeEach(async ({page}) => {
    user = await createArtifactUser("character");
    character = await seedArtifact({
      appearance,
      kind: "character",
      name: "Maya",
      owner: user,
      versions: [{svg: textSvg("Maya")}],
    });
    await loginAs(page, user);
    await openStudio(page);
  });

  test.afterEach(async () => {
    await character.remove();
    await clearArtifactsOwnedBy(user);
  });

  test("lists the character by name and shows its appearance in the viewer", async ({page}) => {
    await pickFilter(page, "Characters");
    const row = page.getByTestId(`studio-artifact-${character.id}`);
    await expect(row).toContainText("Maya");

    await row.click();
    await expect(page.getByTestId("artifact-viewer")).toBeVisible();
    await expect(page.getByText(appearance)).toBeVisible();
  });
});
