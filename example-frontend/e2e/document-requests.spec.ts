import {expect, test} from "@playwright/test";
import {latestCode} from "./helpers/devOutbox";
import {loginAs} from "./helpers/login";

test.describe("Document requests", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page);
    await page.goto("/documents?section=files");
    await page.getByTestId("document-request-files-button").waitFor({state: "visible"});
  });

  test("recipient uploads requested files into the owner's Documents", async ({
    browser,
    page,
    request,
  }) => {
    // Unique per run: .devdata/storage and the dev outbox persist between runs.
    const runId = Date.now().toString(36);
    const recipient = `family-${runId}@example.com`;
    const uploadName = `form-${runId}.pdf`;

    // Arrange through the owner's UI: one request link.
    await page.getByTestId("document-request-files-button").click();
    await page.getByTestId("request-modal").waitFor({state: "visible"});
    await page.getByTestId("request-email-input").fill(recipient);
    await page.getByTestId("request-create-button").click();
    await page.getByTestId("request-link-text").waitFor({state: "visible"});
    const linkText = (await page.getByTestId("request-link-text").textContent()) ?? "";
    const token = linkText.split("/upload/")[1]?.trim() ?? "";
    expect(token.length).toBeGreaterThan(0);

    // The recipient is signed out.
    const context = await browser.newContext();
    const recipientPage = await context.newPage();
    await recipientPage.goto(`/upload/${token}`);
    await recipientPage.getByTestId("upload-screen").waitFor({state: "visible"});

    await recipientPage.getByTestId("share-email-input").fill(recipient);
    await recipientPage.getByTestId("share-send-code-button").click();
    await recipientPage.getByTestId("share-sent-text").waitFor({state: "visible"});
    const code = await latestCode(request, recipient);
    await recipientPage.getByTestId("share-code-input").fill(code);
    await recipientPage.getByTestId("share-verify-button").click();
    await recipientPage.getByTestId("upload-pick-button").waitFor({state: "visible"});
    await expect(recipientPage.getByTestId("upload-files-left")).toBeVisible();

    const chooserPromise = recipientPage.waitForEvent("filechooser");
    await recipientPage.getByTestId("upload-pick-button").click();
    // On web the pick button may open a Photo Library / Document menu first; wait for either
    // outcome instead of counting the menu item before it has rendered.
    const documentItem = recipientPage.getByText("Document", {exact: true}).first();
    await Promise.race([
      documentItem.waitFor({state: "visible"}),
      chooserPromise.then(() => undefined),
    ]).catch(() => undefined);
    if (await documentItem.isVisible()) {
      await documentItem.click();
    }
    const chooser = await chooserPromise;
    await chooser.setFiles({
      buffer: Buffer.from("%PDF-1.4\nrequested form\n"),
      mimeType: "application/pdf",
      name: uploadName,
    });
    await expect(recipientPage.getByTestId("upload-file-row-0")).toContainText(uploadName);
    await expect(recipientPage.getByTestId("upload-file-status-0")).toContainText("Sent");
    await context.close();

    // The owner sees the file under requests/ and the activity row.
    await page.goto("/documents?section=files");
    await page.getByText("requests/").first().click({timeout: 30_000});
    // Request folders are named date-plus-link-id, so open each until the uploaded file shows.
    const folders = page.getByText(/^\d{4}-\d{2}-\d{2}-\w+\/$/);
    await folders.first().waitFor({state: "visible"});
    const folderCount = await folders.count();
    let found = false;
    for (let index = 0; index < folderCount && !found; index += 1) {
      await folders.nth(index).click();
      found = await page
        .getByText(uploadName)
        .waitFor({state: "visible", timeout: 3000})
        .then(() => true)
        .catch(() => false);
      if (!found) {
        await page.goto("/documents?section=files");
        await page.getByText("requests/").first().click({timeout: 30_000});
        await folders.first().waitFor({state: "visible"});
      }
    }
    await expect(page.getByText(uploadName).first()).toBeVisible();

    await page.goto("/documents?section=links");
    await page.getByTestId("links-list").waitFor({state: "visible"});
    await page.getByTestId("links-list").getByText(recipient).click();
    await page.getByTestId("link-detail").waitFor({state: "visible"});
    await expect(page.getByTestId("link-detail")).toContainText("File received");
  });
});
