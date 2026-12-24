import {expect, test} from "./fixtures/test";
import {ADMIN_USER, CONSENT_CHANGES_USER} from "./fixtures/testUsers";
import {getAdminToken, setUserAdmin} from "./helpers/adminAuth";
import {saveScreenshot} from "./helpers/artifacts";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {
  acceptPendingConsentForms,
  agreeToConsentForm,
  createConsentForm,
  deleteConsentForm,
  publishConsentForm,
} from "./helpers/consentForms";
import {loginAs} from "./helpers/login";
import {waitForSyncTodosScreen} from "./helpers/syncdbSuite";

// The forms only carry "en", so an en-US browser and answer exercise the snapshot fallback.
const BROWSER_LOCALE = "en-US";

const V1 = {
  en: "Intro paragraph stays.\n\nThe clinic shares records slowly.\n\nThe old billing paragraph goes away.",
};
const V2 = {
  en: "Intro paragraph stays.\n\nThe clinic shares records quickly.\n\nA brand new privacy paragraph arrives.",
};
const V3 = {
  en: "Intro paragraph stays.\n\nThe clinic shares records quickly.\n\nA brand new privacy paragraph arrives.\n\nA third version paragraph.",
};

test.describe("Consent changes panel", () => {
  test.use({locale: BROWSER_LOCALE});

  let adminToken: string;
  let userToken: string;
  const formIds: string[] = [];

  test.beforeAll(async ({request}) => {
    await setUserAdmin(ADMIN_USER.email);
    adminToken = await getAdminToken(request);
    userToken = await signUpOrSignInBetterAuth(request, CONSENT_CHANGES_USER);
  });

  test.beforeEach(async ({request}) => {
    await acceptPendingConsentForms(request, userToken);
    formIds.length = 0;
  });

  test.afterEach(async ({request}) => {
    for (const id of formIds) {
      await deleteConsentForm(request, adminToken, id);
    }
  });

  test("user sees added, removed, and changed blocks after v2 is published", async ({
    page,
    request,
  }) => {
    const v1 = await createConsentForm(request, adminToken, {content: V1});
    formIds.push(v1);
    await agreeToConsentForm(request, userToken, v1, {locale: BROWSER_LOCALE});
    formIds.push(await publishConsentForm(request, adminToken, v1, {content: V2}));

    await loginAs(page, CONSENT_CHANGES_USER);
    const panel = page.getByTestId("consent-form-changes-panel");
    await panel.waitFor({state: "visible"});
    await expect(page.getByTestId("consent-form-changes-subline")).toContainText("Version 1");
    await expect(page.getByTestId("consent-form-changes-subline")).toContainText("version 2");

    const labels = page.locator(
      '[data-testid$="-label"][data-testid^="consent-form-changes-block-"]'
    );
    await expect(labels).toHaveCount(3);
    const texts = (await labels.allTextContents()).map((text) => text.trim()).sort();
    expect(texts).toEqual(["Added", "Changed", "Removed"]);
    await saveScreenshot(panel, "consent-changes-panel-expanded");
  });

  test("toggle hides and shows the blocks", async ({page, request}) => {
    const v1 = await createConsentForm(request, adminToken, {content: V1});
    formIds.push(v1);
    await agreeToConsentForm(request, userToken, v1, {locale: BROWSER_LOCALE});
    formIds.push(await publishConsentForm(request, adminToken, v1, {content: V2}));

    await loginAs(page, CONSENT_CHANGES_USER);
    await page.getByTestId("consent-form-changes-panel").waitFor({state: "visible"});
    const toggle = page.getByTestId("consent-form-changes-toggle");
    const block = page.getByTestId("consent-form-changes-block-0");
    await expect(block).toBeVisible();

    await expect(toggle).toContainText("Hide changes");
    await toggle.click();
    await expect(block).toHaveCount(0);
    await expect(toggle).toContainText("Show changes");
    await saveScreenshot(
      page.getByTestId("consent-form-changes-panel"),
      "consent-changes-panel-collapsed"
    );

    await toggle.click();
    await expect(block).toBeVisible();
  });

  test("a user who skipped v2 sees the diff from version 1 to version 3", async ({
    page,
    request,
  }) => {
    const v1 = await createConsentForm(request, adminToken, {content: V1});
    formIds.push(v1);
    await agreeToConsentForm(request, userToken, v1, {locale: BROWSER_LOCALE});
    const v2 = await publishConsentForm(request, adminToken, v1, {content: V2});
    formIds.push(v2);
    formIds.push(await publishConsentForm(request, adminToken, v2, {content: V3}));

    await loginAs(page, CONSENT_CHANGES_USER);
    const subline = page.getByTestId("consent-form-changes-subline");
    await subline.waitFor({state: "visible"});
    await expect(subline).toContainText("Version 1");
    await expect(subline).toContainText("version 3");
  });

  test("agreeing clears the gate", async ({page, request}) => {
    const v1 = await createConsentForm(request, adminToken, {content: V1});
    formIds.push(v1);
    await agreeToConsentForm(request, userToken, v1, {locale: BROWSER_LOCALE});
    formIds.push(await publishConsentForm(request, adminToken, v1, {content: V2}));

    await loginAs(page, CONSENT_CHANGES_USER);
    await page.getByTestId("consent-form-changes-panel").waitFor({state: "visible"});
    await page.getByTestId("consent-form-agree-button").click();
    await waitForSyncTodosScreen(page);
    await expect(page.getByTestId("consent-form-changes-panel")).toHaveCount(0);
  });
});
