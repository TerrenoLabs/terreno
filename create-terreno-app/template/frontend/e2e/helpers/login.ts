import type {Page} from "@playwright/test";

// The user `terreno dev` seeds into a managed database (T3).
export const SEEDED_USER = {email: "test@example.com", password: "testpassword123"};

/** Signs in through the login screen and waits for the Todos screen. */
export const loginAs = async (page: Page, user = SEEDED_USER): Promise<void> => {
  await page.goto("/login");
  await page.getByTestId("login-screen").waitFor({state: "visible"});
  const anotherWay = page.getByTestId("login-screen-another-way");
  if (await anotherWay.isVisible()) {
    await anotherWay.click();
  }
  await page.getByTestId("login-screen-email-input").fill(user.email);
  await page.getByTestId("login-screen-password-input").fill(user.password);
  await page.getByTestId("login-screen-submit-button").click();
  await page.getByTestId("login-screen").first().waitFor({state: "hidden"});
};
