/**
 * E2: browser proof of the sender's prepare flow (Documents → Signing).
 *
 * Needs the example backend with SIGNING_ENABLED=true and the non-production mailbox endpoints
 * (see signing-api.spec.ts). Runs in the integrated roast, not the fast tier.
 * Arranges state through the API (owner token, foreign owner) and acts through the UI.
 */
import {expect, type Page, test} from "@playwright/test";
import {ADMIN_USER, SIGNING_EMPTY_USER, TEST_USER} from "./fixtures/testUsers";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {loginAs} from "./helpers/login";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Rotate 90>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
);
const FIELD_TYPES = ["signature", "initials", "date", "text"] as const;
const VIEWPORTS = {narrow: {height: 800, width: 390}, wide: {height: 900, width: 1280}};

const openSigning = async (page: Page): Promise<void> => {
  await page.goto("/documents?section=signing");
  await page.getByTestId("signing-section").first().waitFor({state: "visible"});
};

const upload = async (page: Page, name = "agreement.pdf", body: Buffer = MINIMAL_PDF) => {
  await page.getByTestId("signing-upload-input").setInputFiles({
    buffer: body,
    mimeType: "application/pdf",
    name,
  });
};

const addRecipients = async (page: Page): Promise<void> => {
  for (const [index, person] of [
    ["0", {email: "ada@example.com", name: "Ada"}],
    ["1", {email: "bo@example.com", name: "Bo"}],
  ] as const) {
    await page.getByTestId("signing-add-recipient-button").click();
    await page.getByTestId(`signing-recipient-${index}-name-input`).fill(person.name);
    await page.getByTestId(`signing-recipient-${index}-email-input`).fill(person.email);
  }
};

// Each test signs in and then opens Documents: two full loads of the web bundle, three with the
// reload case. Against a dev bundle that alone can use the default 30s CI budget.
test.describe.configure({timeout: 120_000});

test.describe("Signing: prepare an agreement", () => {
  test.beforeEach(async ({page}) => {
    await loginAs(page, ADMIN_USER);
    await openSigning(page);
  });

  test("user uploads a PDF and sees its first page", async ({page}) => {
    await upload(page);
    await page.getByTestId("signing-placement").first().waitFor({state: "visible"});
    await expect(page.getByTestId("placement-page-0")).toBeVisible();
  });

  test("user sees an explicit rejection for an unsupported file", async ({page}) => {
    await upload(page, "notes.pdf", Buffer.from("not a pdf"));
    await expect(page.getByTestId("signing-error").first()).toBeVisible();
    await expect(page.getByTestId("signing-placement")).toHaveCount(0);
  });

  test("user can place each field type twice on a rotated page, reassign and remove", async ({
    page,
  }) => {
    await upload(page);
    await page.getByTestId("signing-placement").first().waitFor({state: "visible"});
    await addRecipients(page);
    for (const type of FIELD_TYPES) {
      for (let i = 0; i < 2; i += 1) {
        await page.getByTestId(`signing-add-${type}-button`).click();
      }
    }
    await expect(page.locator('[data-testid^="placement-spot-"][role]')).toHaveCount(8);
    const first = page.locator('[data-testid^="placement-spot-"]').first();
    await first.focus();
    await page.keyboard.press("ArrowRight");
    await page.getByTestId("signing-spot-assignee-select").first().selectOption({label: "Bo"});
    await page.getByTestId("signing-spot-remove-button").first().click();
    await expect(page.locator('[data-testid^="placement-spot-"][role]')).toHaveCount(7);
  });

  test("user resumes after reload with the saved geometry", async ({page}) => {
    await upload(page);
    await page.getByTestId("signing-placement").first().waitFor({state: "visible"});
    await addRecipients(page);
    await page.getByTestId("signing-add-signature-button").click();
    const spot = page.locator('[data-testid^="placement-spot-"]').first();
    const before = await spot.boundingBox();
    await page.getByTestId("signing-save-draft-button").click();
    await page.getByTestId("signing-saved-text").waitFor({state: "visible"});
    await page.reload();
    await page.getByTestId("signing-section").first().waitFor({state: "visible"});
    await page.getByTestId("signing-resume-button").first().click();
    const after = await page.locator('[data-testid^="placement-spot-"]').first().boundingBox();
    expect(after?.x).toBeCloseTo(before?.x ?? -1, 0);
    expect(after?.y).toBeCloseTo(before?.y ?? -1, 0);
  });

  for (const [name, viewport] of Object.entries(VIEWPORTS)) {
    test(`user can review recipients, send and see the draft lock on a ${name} screen`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await upload(page);
      await page.getByTestId("signing-placement").first().waitFor({state: "visible"});
      await addRecipients(page);
      // Every recipient needs a signature field before the request can be reviewed.
      await page.getByTestId("signing-add-signature-button").click();
      await page.getByTestId("signing-add-signature-button").click();
      await page.getByTestId("signing-spot-assignee-select").nth(1).selectOption({label: "Bo"});
      await page.getByTestId("signing-review-button").click();
      await expect(page.getByTestId("signing-review-recipients")).toContainText("ada@example.com");
      await page.getByTestId("signing-send-button").click();
      await page.getByTestId("signing-locked").first().waitFor({state: "visible"});
      await expect(page.getByTestId("signing-add-signature-button")).toHaveCount(0);
      await expect(page.getByTestId("signing-send-button")).toHaveCount(0);
    });
  }
});

test.describe("Signing: first visit", () => {
  // A user with no requests of their own: other signing specs fill ADMIN_USER's list.
  test.beforeEach(async ({page}) => {
    await loginAs(page, SIGNING_EMPTY_USER);
    await openSigning(page);
  });

  test("user with no signature requests sees the empty state", async ({page}) => {
    await expect(page.getByTestId("signing-empty").first()).toBeVisible();
    await expect(page.getByTestId("signing-upload-input")).toBeAttached();
  });
});

test.describe("Signing: access control", () => {
  test("another user cannot read a draft's pages", async ({request}) => {
    const owner = await signUpOrSignInBetterAuth(request, {
      email: ADMIN_USER.email,
      name: ADMIN_USER.name,
      password: ADMIN_USER.password,
    });
    const started = await request.post(`${API_URL}/signing/start`, {
      data: {},
      headers: {authorization: `Bearer ${owner}`},
    });
    const id = ((await started.json()) as {data: {id: string}}).data.id;
    const other = await signUpOrSignInBetterAuth(request, {
      email: TEST_USER.email,
      name: TEST_USER.name,
      password: TEST_USER.password,
    });
    const res = await request.post(`${API_URL}/signing/${id}/retrieve`, {
      data: {page: 0},
      headers: {authorization: `Bearer ${other}`},
    });
    expect(res.status()).toBe(404);
  });

  test("a section deep link on a native-sized browser session still requires login", async ({
    page,
  }) => {
    await page.goto("/documents?section=signing");
    await page.getByTestId("login-screen").first().waitFor({state: "visible"});
  });
});
