import type {Browser, Page} from "@playwright/test";
import {expect, test} from "@playwright/test";
import {latestCode, outboxFor} from "./helpers/devOutbox";
import {loginAs} from "./helpers/login";

// The owner is the subject each test creates; the recipient runs in a signed-out context.
const createShareLink = async ({
  fileName,
  page,
  recipient,
}: {
  fileName: string;
  page: Page;
  recipient: string;
}): Promise<string> => {
  await loginAs(page);
  await page.goto("/documents?section=files");
  await page.getByTestId("document-upload-button").waitFor({state: "visible"});
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByTestId("document-upload-button").click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    buffer: Buffer.from("recipient bytes"),
    mimeType: "text/plain",
    name: fileName,
  });
  await page.getByText(fileName).first().waitFor({state: "visible"});
  // The nearest ancestor holding a Share button is this file's row, not the first row listed.
  await page
    .getByText(fileName)
    .first()
    .locator('xpath=ancestor::*[.//*[@aria-label="Share"]][1]')
    .getByLabel("Share")
    .click();
  await page.getByTestId("share-modal").waitFor({state: "visible"});
  await page.getByTestId("share-email-input").fill(recipient);
  await page.getByTestId("share-create-button").click();
  const linkText = (await page.getByTestId("share-link-text").textContent()) ?? "";
  const token = linkText.split("/share/")[1]?.trim() ?? "";
  expect(token.length).toBeGreaterThan(0);
  return token;
};

const openSignedOut = async (browser: Browser, token: string) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/share/${token}`);
  await page.getByTestId("share-screen").waitFor({state: "visible"});
  return {context, page};
};

test.describe("Document sharing (recipient)", () => {
  test("recipient verifies their email and downloads once", async ({browser, page, request}) => {
    const recipient = "e4-recipient@example.com";
    const noteName = `note-${Date.now()}.txt`;
    const token = await createShareLink({fileName: noteName, page, recipient});
    const {context, page: recipientPage} = await openSignedOut(browser, token);

    await recipientPage.getByTestId("share-email-input").fill(recipient);
    await recipientPage.getByTestId("share-send-code-button").click();
    await recipientPage.getByTestId("share-sent-text").waitFor({state: "visible"});

    const code = await latestCode(request, recipient);
    await recipientPage.getByTestId("share-code-input").fill(code);
    await recipientPage.getByTestId("share-verify-button").click();
    await expect(recipientPage.getByTestId("share-file-name")).toContainText(noteName);

    const downloadPromise = recipientPage.waitForEvent("download");
    await recipientPage.getByTestId("share-download-button").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(noteName);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString()).toBe("recipient bytes");

    await recipientPage.goto(`/share/${token}`);
    await expect(recipientPage.getByTestId("share-status-used")).toBeVisible();
    await context.close();
  });

  test("wrong email gets no code and five wrong codes lock the link", async ({
    browser,
    page,
    request,
  }) => {
    const recipient = "e5-recipient@example.com";
    const stranger = "e5-stranger@example.com";
    const token = await createShareLink({fileName: "locked.txt", page, recipient});
    const {context, page: recipientPage} = await openSignedOut(browser, token);

    await recipientPage.getByTestId("share-email-input").fill(stranger);
    await recipientPage.getByTestId("share-send-code-button").click();
    await expect(recipientPage.getByTestId("share-sent-text")).toContainText(
      "If that address matches, we sent a code."
    );
    expect(await outboxFor(request, stranger)).toHaveLength(0);

    // Only wrong codes typed with the recipient's own email count toward the lockout.
    await recipientPage.goto(`/share/${token}`);
    await recipientPage.getByTestId("share-email-input").fill(recipient);
    await recipientPage.getByTestId("share-send-code-button").click();
    await recipientPage.getByTestId("share-code-input").waitFor({state: "visible"});
    for (let attempt = 0; attempt < 5; attempt++) {
      await recipientPage.getByTestId("share-code-input").fill("000000");
      await recipientPage.getByTestId("share-verify-button").click();
      if (attempt < 4) {
        await expect(recipientPage.getByTestId("share-error-text")).toBeVisible();
      }
    }
    await expect(recipientPage.getByTestId("share-status-locked")).toBeVisible();

    // Reopening a locked link (status answers 410 locked) still shows the locked message.
    await recipientPage.goto(`/share/${token}`);
    await expect(recipientPage.getByTestId("share-status-locked")).toBeVisible();
    await expect(recipientPage.getByTestId("share-email-input")).toHaveCount(0);
    await context.close();
  });
});
