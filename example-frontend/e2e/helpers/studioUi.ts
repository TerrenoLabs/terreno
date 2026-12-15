import type {Page} from "@playwright/test";

/**
 * Studio UI contract the specs drive (the implementation provides these testIDs and words):
 * tab `tab-studio`, screen `studio-screen`, filters shown as the words Images / Designs /
 * Templates / Characters, rows `studio-artifact-<id>`, workspace picker `studio-workspace-picker`
 * listing **Personal** and each org by name.
 */
export const openStudio = async (page: Page): Promise<void> => {
  await page.goto("/studio");
  await page.getByTestId("studio-screen").waitFor({state: "visible"});
};

export const pickWorkspace = async (page: Page, label: string): Promise<void> => {
  await page.getByTestId("studio-workspace-picker").click();
  await page.getByText(label, {exact: true}).last().click();
};

export const pickFilter = async (
  page: Page,
  filter: "Images" | "Designs" | "Templates" | "Characters"
): Promise<void> => {
  await page.getByText(filter, {exact: true}).first().click();
};
