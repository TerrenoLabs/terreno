import type {Page} from "@playwright/test";

/**
 * Studio UI contract the specs drive: Studio is the right side panel of the AI chat, opened with
 * `ai-studio-button`. The panel is `studio-panel`, its kind filter `studio-filter`, its rows
 * `studio-artifact-<id>`. `ai-workspace-picker` above the chat lists **Personal** and each org.
 */
export const openStudio = async (page: Page): Promise<void> => {
  await page.goto("/ai");
  await page.getByTestId("ai-studio-button").click();
  await page.getByTestId("studio-panel").waitFor({state: "visible"});
};

export const pickWorkspace = async (page: Page, label: string): Promise<void> => {
  await page.getByTestId("ai-workspace-picker").click();
  await page.getByText(label, {exact: true}).last().click();
};

export const pickFilter = async (
  page: Page,
  filter: "Images" | "Designs" | "Templates" | "Characters"
): Promise<void> => {
  await page.getByTestId("studio-filter").click();
  await page.getByText(filter, {exact: true}).last().click();
};
