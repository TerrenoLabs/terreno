import {expect, test} from "@playwright/test";
import {loginAs} from "./helpers/login";

test.describe("Document sharing (owner)", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page);
    await page.goto("/documents?section=files");
    await page.getByTestId("document-upload-button").waitFor({state: "visible"});
  });

  test("user can share a file and copy the link", async ({page}) => {
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByTestId("document-upload-button").click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      buffer: Buffer.from("hello from the owner"),
      mimeType: "text/plain",
      name: "note.txt",
    });
    await page.getByText("note.txt").first().waitFor({state: "visible"});

    await page.getByLabel("Share").first().click();
    await page.getByTestId("share-modal").waitFor({state: "visible"});
    await page.getByTestId("share-email-input").fill("recipient@example.com");
    await page.getByTestId("share-send-email-checkbox").click();
    await page.getByTestId("share-create-button").click();

    await expect(page.getByTestId("share-link-text")).toContainText("http://localhost:8082/share/");
    await expect(page.getByTestId("share-copy-button")).toBeVisible();
  });
});
