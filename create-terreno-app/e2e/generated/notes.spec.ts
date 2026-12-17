import {expect, test} from "@playwright/test";
import {loginAs} from "./helpers/login";

// Copied into the generated app's frontend/e2e/ by scripts/ci/check-bootstrap-app.sh.
test.describe("Notes", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page);
  });

  test("user can create, edit and delete a note", async ({page}) => {
    const screen = page.getByTestId("notes-screen").filter({visible: true}).first();
    const items = page.locator('[data-testid^="notes-item-"]');

    await page.getByTestId("tab-notes").click();
    await screen.waitFor({state: "visible"});
    await expect(page.getByTestId("notes-empty")).toBeVisible();

    await page.getByTestId("notes-create-button").click();
    await page.getByTestId("note-form-title-input").fill("First note");
    await page.getByTestId("note-form-save-button").click();
    await screen.waitFor({state: "visible"});
    await expect(items.filter({hasText: "First note"})).toBeVisible();

    await items.filter({hasText: "First note"}).click();
    await page.getByTestId("note-detail-screen").waitFor({state: "visible"});
    await page.getByTestId("note-form-title-input").fill("Renamed note");
    await page.getByTestId("note-form-save-button").click();
    await screen.waitFor({state: "visible"});
    await expect(items.filter({hasText: "Renamed note"})).toBeVisible();

    await page.reload();
    await screen.waitFor({state: "visible"});
    await expect(items.filter({hasText: "Renamed note"})).toBeVisible();

    await items.filter({hasText: "Renamed note"}).click();
    await page.getByTestId("note-detail-delete-button").click();
    await page.getByRole("button", {exact: true, name: "Confirm"}).click();
    await expect(page.getByTestId("notes-empty")).toBeVisible();
  });
});
