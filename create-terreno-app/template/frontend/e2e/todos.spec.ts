import {expect, test} from "@playwright/test";
import {loginAs} from "./helpers/login";

test.describe("Todos", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page);
    await page.getByTestId("todos-screen").filter({visible: true}).first().waitFor();
  });

  test("user adds a todo and still sees it after a reload", async ({page}) => {
    const title = `Buy milk ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    await page.getByTestId("todos-title-input").fill(title);
    await page.getByTestId("todos-add-button").click();
    await expect(page.locator('[data-testid^="todos-item-"]', {hasText: title})).toBeVisible();

    await page.reload();
    await page.getByTestId("todos-screen").filter({visible: true}).first().waitFor();
    await expect(page.locator('[data-testid^="todos-item-"]', {hasText: title})).toBeVisible();
  });
});
