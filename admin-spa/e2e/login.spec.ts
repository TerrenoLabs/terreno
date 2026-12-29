import {expect, test} from "@playwright/test";
import {E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD} from "./credentials";

/**
 * End-to-end: an anonymous visitor opening the SPA root is redirected to the login
 * screen, which renders the config-driven brand name and auth providers. Exercises the
 * full client stack — AppConfigGate (loads app-config.json), StoreProvider (builds the
 * Better Auth client and mounts SessionProvider), and AdminGate (no session -> /login).
 */
test("anonymous visitor is redirected to the login screen", async ({page}) => {
  await page.goto("/console/");

  // AdminGate redirects unauthenticated users to /login (client-side).
  await page.waitForURL(/\/console\/login/, {timeout: 20_000});

  await expect(page.getByText("Terreno Admin (e2e)")).toBeVisible();
  await expect(page.getByTestId("admin-spa-login-email")).toBeVisible();
  await expect(page.getByTestId("admin-spa-login-password")).toBeVisible();
  await expect(page.getByTestId("admin-spa-login-submit")).toBeVisible();
  // app-config declares the google provider, so the social button renders.
  await expect(page.getByTestId("admin-spa-login-google")).toBeVisible();
});

/**
 * E2: the Express gate redirects an anonymous visit to a protected page on the server, before
 * any HTML is rendered, and the login screen sends the user back to the page they asked for.
 */
test.describe("server-side login redirect", () => {
  test("anonymous request to a protected page gets a server 302 to login with returnTo", async ({
    page,
  }) => {
    const response = await page.request.get("/console/Todo", {maxRedirects: 0});
    expect(response.status()).toBe(302);
    expect(response.headers().location).toBe("/console/login?returnTo=%2FTodo");
  });

  test("after sign-in the user lands on the page they asked for", async ({page}) => {
    await page.goto("/console/Todo");
    await page.waitForURL(/\/console\/login\?returnTo=%2FTodo/);
    await expect(page.getByTestId("admin-spa-login-email")).toBeVisible();

    await page.getByTestId("admin-spa-login-email").fill(E2E_ADMIN_EMAIL);
    await page.getByTestId("admin-spa-login-password").fill(E2E_ADMIN_PASSWORD);
    await page.getByTestId("admin-spa-login-submit").click();

    await page.waitForURL(/\/console\/Todo$/, {timeout: 20_000});
  });

  test("an unsafe returnTo is ignored after sign-in", async ({page}) => {
    await page.goto("/console/login?returnTo=https%3A%2F%2Fevil.example");
    await expect(page.getByTestId("admin-spa-login-email")).toBeVisible();

    await page.getByTestId("admin-spa-login-email").fill(E2E_ADMIN_EMAIL);
    await page.getByTestId("admin-spa-login-password").fill(E2E_ADMIN_PASSWORD);
    await page.getByTestId("admin-spa-login-submit").click();

    await page.waitForURL(/\/console\/?$/, {timeout: 20_000});
  });
});

/**
 * End-to-end: email/password login against the test server's mock better-auth
 * endpoints. Exercises the login form, `authClient.signIn.email`, the session cookie,
 * the session refresh (get-session), and AdminGate's admin check (`/admin/config` 200) before
 * rendering the admin home (models grid from config).
 */
test("admin logs in with email/password and sees the admin home", async ({page}) => {
  await page.goto("/console/login");
  await expect(page.getByTestId("admin-spa-login-email")).toBeVisible();

  await page.getByTestId("admin-spa-login-email").fill(E2E_ADMIN_EMAIL);
  await page.getByTestId("admin-spa-login-password").fill(E2E_ADMIN_PASSWORD);
  await page.getByTestId("admin-spa-login-submit").click();

  // Successful sign-in routes back to the SPA root, which renders AdminHome
  // from the (mocked) /admin/config response.
  await page.waitForURL(/\/console\/?$/, {timeout: 20_000});
  // @terreno/ui Box with onClick exposes testID as `${id}-clickable` (see ui/src/Box.tsx).
  await expect(page.getByTestId("admin-home-models-grid-Todo-clickable")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("admin-home-models-grid-User-clickable")).toBeVisible();
});

/**
 * End-to-end: a failed sign-in (mock better-auth returns 401) surfaces the error
 * message on the login screen and does not navigate away.
 */
test("wrong password shows an error and stays on the login screen", async ({page}) => {
  await page.goto("/console/login");
  await expect(page.getByTestId("admin-spa-login-email")).toBeVisible();

  await page.getByTestId("admin-spa-login-email").fill(E2E_ADMIN_EMAIL);
  await page.getByTestId("admin-spa-login-password").fill("not-the-password");
  await page.getByTestId("admin-spa-login-submit").click();

  await expect(page.getByTestId("admin-spa-login-error")).toBeVisible({timeout: 20_000});
  await expect(page).toHaveURL(/\/console\/login/);
});

test("the standalone console loads every managed gateway screen from admin config", async ({
  page,
}) => {
  await page.route("**/mcp-gateway/policy", (route) =>
    route.fulfill({
      json: {
        data: {
          apps: [],
          catalog: ["search", "edit"].map((name, index) => ({
            access: index ? "write" : "read",
            endpoint: "https://host/mcp",
            label: name,
            scope: name,
            tools: [name],
          })),
          clients: [],
          enabledScopes: [],
          machines: [],
          ownerIds: [],
          revision: 0,
          tokens: [],
        },
      },
    })
  );
  await page.goto("/console/gateway-connections");
  await page.getByTestId("admin-spa-login-email").fill(E2E_ADMIN_EMAIL);
  await page.getByTestId("admin-spa-login-password").fill(E2E_ADMIN_PASSWORD);
  await page.getByTestId("admin-spa-login-submit").click();
  await page.waitForURL(/\/console\/gateway-connections$/);
  for (const [view, title] of [
    ["connections", "Connections"],
    ["owners", "Owners"],
    ["apps", "OAuth apps"],
    ["machines", "Service tokens"],
  ]) {
    await page.goto(`/console/gateway-${view}`);
    await expect(page.getByTestId(`gateway-${view}-screen`)).toBeVisible();
    await expect(page.getByText(title, {exact: true}).first()).toBeVisible();
    if (view === "connections") {
      const edit = page.getByTestId("gateway-connection-edit");
      await expect(edit).toHaveCount(1);
      await edit.click();
      const all = page.getByTestId("gateway-connection-all");
      await all.click();
      await expect(page.getByTestId("gateway-connection-toggle-search")).toBeChecked();
      await page.getByTestId("gateway-connection-toggle-edit").press("Space");
      await expect(all).toHaveAttribute("aria-checked", "mixed");
      await expect(page.getByTestId("gateway-connection-toggle-edit")).not.toBeChecked();
    }
    await expect(page.getByTestId("gateway-save-button")).toBeVisible();
  }
});
