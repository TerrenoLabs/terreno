import type {APIRequestContext, Browser, BrowserContext, Page} from "@playwright/test";
import {expect, test} from "@playwright/test";
import {FAKE_GPS_TEXT, jpegWithGps} from "./fixtures/exifJpeg";
import {TEST_USER} from "./fixtures/testUsers";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {latestCode} from "./helpers/devOutbox";
import {pickWithFilePicker} from "./helpers/filePicker";
import {loginAs} from "./helpers/login";

const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";

/** Creates a request link in the owner's UI and verifies it as the signed-out recipient. */
const openRequestAsRecipient = async ({
  browser,
  page,
  recipient,
  request,
}: {
  browser: Browser;
  page: Page;
  recipient: string;
  request: APIRequestContext;
}): Promise<{context: BrowserContext; recipientPage: Page}> => {
  await page.getByTestId("document-request-files-button").click();
  await page.getByTestId("request-modal").waitFor({state: "visible"});
  await page.getByTestId("request-email-input").fill(recipient);
  await page.getByTestId("request-create-button").click();
  await page.getByTestId("request-link-text").waitFor({state: "visible"});
  const linkText = (await page.getByTestId("request-link-text").textContent()) ?? "";
  const token = linkText.split("/upload/")[1]?.trim() ?? "";
  expect(token.length).toBeGreaterThan(0);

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
  return {context, recipientPage};
};

/** The bytes of a file the owner received under requests/, read through the owner's API. */
const downloadRequestedFile = async ({
  name,
  request,
}: {
  name: string;
  request: APIRequestContext;
}): Promise<Buffer> => {
  const token = await signUpOrSignInBetterAuth(request, TEST_USER);
  const headers = {authorization: `Bearer ${token}`};
  const list = async (
    prefix: string
  ): Promise<{files: {fullPath: string; name: string}[]; folders: string[]}> => {
    const response = await request.get(
      `${API_URL}/documents/?prefix=${encodeURIComponent(prefix)}`,
      {headers}
    );
    expect(response.status()).toBe(200);
    return response.json();
  };
  const {folders} = await list("requests/");
  for (const folder of folders) {
    const match = (await list(folder)).files.find((file) => file.name === name);
    if (match) {
      const response = await request.get(
        `${API_URL}/documents/download/${match.fullPath.split("/").map(encodeURIComponent).join("/")}`,
        {headers}
      );
      expect(response.status()).toBe(200);
      return response.body();
    }
  }
  throw new Error("The requested file is not in any requests/ folder");
};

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

    // Arrange through the owner's UI: one request link, verified by the signed-out recipient.
    const {context, recipientPage} = await openRequestAsRecipient({
      browser,
      page,
      recipient,
      request,
    });
    await expect(recipientPage.getByTestId("upload-files-left")).toBeVisible();
    await expect(recipientPage.getByTestId("upload-size-limit-text")).toContainText(
      /^Up to [\d.]+ MB per file$/
    );

    await pickWithFilePicker({
      file: {
        buffer: Buffer.from("%PDF-1.4\nrequested form\n"),
        mimeType: "application/pdf",
        name: uploadName,
      },
      page: recipientPage,
      source: "document",
      triggerTestID: "upload-pick-button",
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

  test("a photo sent through a request link reaches the owner without its location", async ({
    browser,
    page,
    request,
  }) => {
    const runId = Date.now().toString(36);
    const recipient = `photo-${runId}@example.com`;
    // Chromium re-encodes the photo before upload, so this proves the end result; the server's
    // own stripping is covered by admin-backend's imageMetadata tests. A .jpg name stays the
    // same either way.
    const photoName = `photo-${runId}.jpg`;
    const photo = jpegWithGps();
    expect(photo.includes(FAKE_GPS_TEXT)).toBe(true);

    const {context, recipientPage} = await openRequestAsRecipient({
      browser,
      page,
      recipient,
      request,
    });
    await pickWithFilePicker({
      file: {buffer: photo, mimeType: "image/jpeg", name: photoName},
      page: recipientPage,
      source: "photo",
      triggerTestID: "upload-pick-button",
    });
    await expect(recipientPage.getByTestId("upload-file-row-0")).toContainText(photoName);
    await expect(recipientPage.getByTestId("upload-file-status-0")).toContainText("Sent");
    await context.close();

    const stored = await downloadRequestedFile({name: photoName, request});
    expect(stored.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(stored.includes(FAKE_GPS_TEXT)).toBe(false);
    expect(stored.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
  });
});
