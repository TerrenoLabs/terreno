import {execFile} from "node:child_process";
import path from "node:path";
import {promisify} from "node:util";
import {expect, test} from "./fixtures/test";
import {loginAs} from "./helpers/login";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "../..");
const CODE_AND_ID =
  /^([a-z0-9-]+) · ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

test.describe("Error details toast", () => {
  test.beforeEach(async ({page, consoleGuard}) => {
    // The rejected request logs a failed-resource console error by design.
    consoleGuard.allow(/40\d|Failed to load resource|Current password|password/i);
    await loginAs(page);
    await page.goto("/profile");
    await page
      .getByTestId("profile-email-input.edit-clickable")
      .first()
      .waitFor({state: "visible"});
  });

  test("user sees the error code and request id when a save is rejected", async ({page}) => {
    await page.getByTestId("profile-email-input.edit-clickable").first().click();
    const emailInput = page.getByTestId("profile-email-input").first();
    await emailInput.waitFor({state: "visible"});
    await emailInput.clear();
    await emailInput.fill(`changed-${Date.now()}@terreno.dev`);
    await page.getByTestId("profile-current-password-input").fill("definitely-wrong-password");
    await page.getByTestId("profile-email-input.save").first().click();

    const toast = page.getByTestId("error-toast").first();
    await toast.waitFor({state: "visible"});
    const text = (await toast.innerText()).split("\n").join(" ");
    const match = text.match(
      /([a-z0-9-]+) · ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/
    );
    expect(match, `toast text: ${text}`).not.toBeNull();
    expect(CODE_AND_ID.test(`${match?.[1]} · ${match?.[2]}`)).toBe(true);

    const requestId = match?.[2] as string;
    const {stdout} = await execFileAsync(
      "bun",
      ["run", "--cwd", REPO_ROOT, "terreno", "logs", "--request", requestId],
      {env: {...process.env}}
    );
    expect(stdout).toContain(requestId);
  });
});
