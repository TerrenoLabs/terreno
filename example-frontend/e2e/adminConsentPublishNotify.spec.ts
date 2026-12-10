import {expect, test} from "./fixtures/test";
import {getAdminToken, loginAsAdmin} from "./helpers/adminAuth";
import {saveScreenshot} from "./helpers/artifacts";
import {createConsentForm, deleteConsentForm} from "./helpers/consentForms";

const API_URL = process.env.BACKEND_URL ?? "http://localhost:4000";

interface VersionEventBody {
  data?: {_id?: string; versionEvent?: {notify?: boolean; status?: string}};
}

test.describe("Admin publish with notify", () => {
  let adminToken: string;
  const formIds: string[] = [];

  test.beforeAll(async ({request}) => {
    adminToken = await getAdminToken(request);
  });

  test.beforeEach(() => {
    formIds.length = 0;
  });

  test.afterEach(async ({request}) => {
    for (const id of formIds) {
      await deleteConsentForm(request, adminToken, id);
    }
  });

  test("admin publishes a new version and chooses to notify affected users", async ({
    consoleGuard,
    page,
    request,
  }) => {
    consoleGuard.allow("UTC is not a valid timezone");
    const formId = await createConsentForm(request, adminToken);
    formIds.push(formId);

    const original = await request.get(`${API_URL}/consent-forms/${formId}`, {
      headers: {authorization: `Bearer ${adminToken}`},
    });
    const slug = ((await original.json()) as {data?: {slug?: string}}).data?.slug ?? "";

    await loginAsAdmin(page);
    await page.goto(`/admin/consent-forms/${formId}`);
    await page.getByTestId("consent-form-publish-button").waitFor({state: "visible"});
    await page.getByTestId("consent-form-publish-button").click();

    const checkbox = page.getByTestId("consent-form-publish-notify-checkbox-clickable");
    await checkbox.waitFor({state: "visible"});
    await checkbox.click();
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
    await saveScreenshot(
      page.getByTestId("consent-form-publish-modal"),
      "admin-publish-notify-checked"
    );
    await page.getByTestId("consent-form-publish-modal-primary").click();

    await expect(
      page.getByText("New version published. Affected users will be notified.")
    ).toBeVisible();

    // The publish action creates version 2 of the same slug; find it through the API.
    let newId = "";
    await expect
      .poll(
        async () => {
          const res = await request.get(`${API_URL}/consent-forms?slug=${slug}&version=2`, {
            headers: {authorization: `Bearer ${adminToken}`},
          });
          const list = (await res.json()) as {data?: Array<{_id: string; versionEvent?: object}>};
          const match = list.data?.find((form) => form.versionEvent !== undefined);
          newId = match?._id ?? "";
          return newId;
        },
        {timeout: 10_000}
      )
      .not.toBe("");
    formIds.push(newId);

    await expect
      .poll(
        async () => {
          const res = await request.get(`${API_URL}/consent-forms/${newId}`, {
            headers: {authorization: `Bearer ${adminToken}`},
          });
          const body = (await res.json()) as VersionEventBody;
          return `${body.data?.versionEvent?.notify}:${body.data?.versionEvent?.status}`;
        },
        {timeout: 10_000}
      )
      .toBe("true:done");
  });

  test("admin toggles the notify checkbox from the keyboard with Space", async ({
    consoleGuard,
    page,
    request,
  }) => {
    consoleGuard.allow("UTC is not a valid timezone");

    const formId = await createConsentForm(request, adminToken);
    formIds.push(formId);

    await loginAsAdmin(page);
    await page.goto(`/admin/consent-forms/${formId}`);
    await page.getByTestId("consent-form-publish-button").waitFor({state: "visible"});
    await page.getByTestId("consent-form-publish-button").click();

    const checkbox = page.getByTestId("consent-form-publish-notify-checkbox-clickable");
    await checkbox.waitFor({state: "visible"});
    await checkbox.focus();
    await page.keyboard.press("Space");
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Space");
    await expect(checkbox).toHaveAttribute("aria-checked", "false");
  });
});
