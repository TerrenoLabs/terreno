import {expect, test} from "@playwright/test";
import {getAdminToken} from "./helpers/adminAuth";
import {loginAs} from "./helpers/login";

test.describe("Document sharing (owner)", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page);
    await page.goto("/documents?section=files");
    await page.getByTestId("document-upload-button").waitFor({state: "visible"});
  });

  test("user can share a file and copy the link", async ({page}) => {
    // .devdata/storage persists between runs, so each run uses its own file name.
    const fileName = `note-${Date.now()}.txt`;
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByTestId("document-upload-button").click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      buffer: Buffer.from("hello from the owner"),
      mimeType: "text/plain",
      name: fileName,
    });
    await page.getByText(fileName).first().waitFor({state: "visible"});

    await page.getByTestId(`documents-share-button-${fileName}`).click();
    await page.getByTestId("share-modal").waitFor({state: "visible"});
    await page.getByTestId("share-email-input").fill("recipient@example.com");
    await page.getByTestId("share-send-email-checkbox").click();
    await page.getByTestId("share-create-button").click();

    await expect(page.getByTestId("share-link-text")).toContainText("http://localhost:8082/share/");
    await expect(page.getByTestId("share-copy-button")).toBeVisible();

    // The new link is listed as Active for the file this run uploaded.
    await page.goto("/documents?section=links");
    await page.getByTestId("links-list").waitFor({state: "visible"});
    const row = page.locator('[data-testid^="links-row-"]').filter({hasText: fileName});
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-testid^="links-status-"]')).toHaveText("Active");
  });
  test("user can revoke a link and see its activity", async ({page, request}) => {
    const recipient = "revoke-recipient@example.com";
    const revokeName = `revoke-note-${Date.now()}.txt`;
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByTestId("document-upload-button").click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      buffer: Buffer.from("bytes for the revoke spec"),
      mimeType: "text/plain",
      name: revokeName,
    });
    await page.getByText(revokeName).first().waitFor({state: "visible"});

    await page.getByTestId(`documents-share-button-${revokeName}`).click();
    await page.getByTestId("share-modal").waitFor({state: "visible"});
    await page.getByTestId("share-email-input").fill(recipient);
    await page.getByTestId("share-create-button").click();
    const linkText = (await page.getByTestId("share-link-text").textContent()) ?? "";
    const token = linkText.split("/share/")[1]?.trim() ?? "";
    expect(token.length).toBeGreaterThan(0);

    // The recipient flow runs through the API: code sent, verified, downloaded.
    const apiBase = process.env.E2E_API_URL ?? "http://localhost:4000";
    const started = await request.post(`${apiBase}/document-links/access/start`, {
      data: {email: recipient, token},
    });
    expect(started.status()).toBe(202);
    const adminToken = await getAdminToken(request);
    const outbox = await request.get(
      `${apiBase}/comms/dev/outbox?to=${encodeURIComponent(recipient)}`,
      {
        headers: {Authorization: `Bearer ${adminToken}`},
      }
    );
    const code = JSON.stringify(await outbox.json()).match(/\b(\d{6})\b/)?.[1] ?? "";
    const verified = await request.post(`${apiBase}/document-links/access/verify`, {
      data: {code, email: recipient, token},
    });
    expect(verified.status()).toBe(200);
    const session = (await verified.json()).data.session as string;
    const downloaded = await request.post(`${apiBase}/documents/links/download`, {
      headers: {Authorization: `DocumentLink ${session}`},
    });
    expect(downloaded.status()).toBe(200);

    await page.goto("/documents?section=links");
    await page.getByTestId("links-list").waitFor({state: "visible"});
    await page.locator('[data-testid^="links-row-"]').filter({hasText: revokeName}).click();
    await page.getByTestId("link-detail").waitFor({state: "visible"});
    await expect(page.getByTestId("link-detail")).toContainText("Code sent");
    await expect(page.getByTestId("link-detail")).toContainText("Verified");
    await expect(page.getByTestId("link-detail")).toContainText("Downloaded");

    await page.getByTestId("link-revoke-button").click();
    await page.getByTestId("link-revoke-confirm").click();
    await expect(page.getByTestId("link-detail")).toContainText("Revoked");
    await expect(page.getByTestId("link-revoke-button")).toHaveCount(0);

    await page.goto(`/share/${token}`);
    // The dev server may still be bundling the share route on its first visit.
    await expect(page.getByTestId("share-status-revoked")).toBeVisible({timeout: 30_000});
  });
});
