import type {Page} from "@playwright/test";
import {expect, test} from "./fixtures/test";
import {addUserRole} from "./helpers/adminAuth";
import {type ApiUser, appUserIdFor, newAuthApiContext, signUpApiUser} from "./helpers/authFlows";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {acceptPendingConsentForms} from "./helpers/consentForms";
import {showOtherSignInMethods} from "./helpers/login";
import {
  callMcp,
  exchangeCode,
  isOAuthDisabled,
  OAUTH_API_URL,
  OAUTH_REDIRECT_URI,
  type PendingAuthorization,
  refreshAccessToken,
  registerClient,
  revokeToken,
  startAuthorization,
  startAuthorizationFor,
  type TokenResponse,
} from "./helpers/mcpOAuth";
import {listTodosAs} from "./helpers/todosApi";

/**
 * MCP OAuth consent on the example app's own `/oauth/consent` route. Needs the example-backend
 * running with MCP_OAUTH_ENABLED=true, PUBLIC_API_URL=http://localhost:4000, and
 * MCP_OAUTH_CONSENT_URL=http://localhost:8082/oauth/consent (set by playwright.config.ts and the
 * CircleCI backend step). The client's redirect URI is unreachable, so the spec fulfils it in the
 * browser and reads the redirect's query from the URL.
 */

const TODO_TITLE = "should-not-exist-via-read-only-grant";

// Fulfils the unreachable client redirect and resolves with the URL the browser was sent to.
const captureRedirect = async (page: Page): Promise<() => Promise<URL>> => {
  let resolveUrl: (url: URL) => void = () => undefined;
  const redirected = new Promise<URL>((resolve) => {
    resolveUrl = resolve;
  });
  await page.route(`${OAUTH_REDIRECT_URI}**`, async (route) => {
    resolveUrl(new URL(route.request().url()));
    await route.fulfill({body: "redirected", contentType: "text/plain", status: 200});
  });
  return () => redirected;
};

// Signs in on the login screen the consent route shows to a signed-out user.
const signInOnConsentRoute = async (page: Page, user: ApiUser): Promise<void> => {
  await page.getByTestId("login-screen").waitFor({state: "visible"});
  await showOtherSignInMethods(page);
  await page.getByTestId("login-screen-email-input").fill(user.email);
  await page.getByTestId("login-screen-password-input").fill(user.password);
  await page.getByTestId("login-screen-submit-button").click();
};

test.describe("example app MCP OAuth consent", () => {
  let pending: PendingAuthorization;

  // Skip, rather than fail, against a backend started without MCP_OAUTH_ENABLED.
  test.beforeAll(async ({playwright}) => {
    const api = await playwright.request.newContext();
    const disabled = await isOAuthDisabled(api);
    await api.dispose();
    test.skip(disabled, "Backend runs without MCP_OAUTH_ENABLED=true");
  });

  // Each test owns its client registration and authorization request.
  test.beforeEach(async ({playwright}) => {
    const api = await newAuthApiContext(playwright);
    pending = await startAuthorization(api);
    await api.dispose();
  });

  test("the authorize redirect points at the example app's /oauth/consent route", async () => {
    expect(pending.consentPath.startsWith("/oauth/consent?request=")).toBe(true);
  });

  test("a signed-out user signs in, narrows the grant to read, and the token cannot create todos", async ({
    page,
    playwright,
  }) => {
    const api = await newAuthApiContext(playwright);
    const user = await signUpApiUser(api, {label: "mcp-consent"});
    // Give the user write access so the narrowed OAuth grant is what blocks creation.
    await addUserRole(user.email, "todoUser");
    const readRedirect = await captureRedirect(page);

    await page.goto(pending.consentPath);
    await signInOnConsentRoute(page, user);
    await page.getByTestId("oauth-consent-screen").waitFor({state: "visible"});

    await expect(page.getByTestId("oauth-consent-client-name")).toContainText("E2E Connector");
    const read = page.getByTestId("oauth-consent-grant-mcp:read");
    const write = page.getByTestId("oauth-consent-grant-mcp:write");
    await expect(read).toContainText("Read your data");
    await expect(write).toContainText("Change your data");
    await expect(read).toHaveAttribute("aria-checked", "true");
    await expect(write).toHaveAttribute("aria-checked", "true");

    await write.click();
    await expect(write).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("oauth-consent-approve-button").click();

    const redirected = await readRedirect();
    const code = redirected.searchParams.get("code");
    expect(code).toBeTruthy();
    expect(redirected.searchParams.get("state")).toBe(pending.state);

    const token = await exchangeCode(api, pending, code ?? "");
    expect(token.status).toBe(200);
    expect(token.body.scope).toBe("mcp:read");
    const bearer = token.body.access_token ?? "";
    expect(bearer).toBeTruthy();

    const listed = await callMcp(api, bearer, "tools/list");
    const names = (listed.result?.tools ?? []).map((tool) => tool.name);
    expect(names).toContain("todos_list");
    expect(names).not.toContain("todos_create");

    const created = await callMcp(api, bearer, "tools/call", {
      arguments: {title: TODO_TITLE},
      name: "todos_create",
    });
    expect(created.error !== undefined || created.result?.isError === true).toBe(true);
    const todos = await listTodosAs(user);
    expect(todos.map((todo) => todo.title)).not.toContain(TODO_TITLE);
    await api.dispose();
  });

  test("a signed-in user who taps Deny is sent back with access_denied and no code", async ({
    page,
    playwright,
  }) => {
    const api = await newAuthApiContext(playwright);
    const user = await signUpApiUser(api, {label: "mcp-consent-deny"});
    const readRedirect = await captureRedirect(page);

    await page.goto(pending.consentPath);
    await signInOnConsentRoute(page, user);
    await page.getByTestId("oauth-consent-deny-button").waitFor({state: "visible"});
    await page.getByTestId("oauth-consent-deny-button").click();

    const redirected = await readRedirect();
    expect(redirected.searchParams.get("error")).toBe("access_denied");
    expect(redirected.searchParams.get("code")).toBeNull();
    expect(redirected.searchParams.get("state")).toBe(pending.state);

    // With no code issued, nothing can be exchanged for this request.
    const token = await exchangeCode(api, pending, "not-a-real-code");
    expect(token.status).toBeGreaterThanOrEqual(400);
    expect(token.body.access_token).toBeUndefined();
    await api.dispose();
  });

  test("a fresh user sees the legal consent modal before the OAuth consent card", async ({
    page,
    playwright,
  }) => {
    const api = await newAuthApiContext(playwright);
    const user = await signUpApiUser(api, {acceptConsents: false, label: "mcp-consent-legal"});

    await page.goto(pending.consentPath);
    await signInOnConsentRoute(page, user);
    await page.getByTestId("consent-form-footer").waitFor({state: "visible"});
    await expect(page.getByTestId("oauth-consent-approve-button")).toHaveCount(0);

    // The seeded forms need scrolling and a drawn signature, so accept through the API and reopen
    // the same request.
    await acceptPendingConsentForms(api, user.bearer, {apiUrl: OAUTH_API_URL});
    await page.goto(pending.consentPath);
    await page.getByTestId("oauth-consent-screen").waitFor({state: "visible"});
    await expect(page.getByTestId("oauth-consent-client-name")).toContainText("E2E Connector");
    await expect(page.getByTestId("consent-form-footer")).toHaveCount(0);
    await api.dispose();
  });
});

interface GatewayPolicy {
  catalog: {key: string; scope: string}[];
  revision: number;
}

const GATEWAY_URL = `${OAUTH_API_URL}/mcp-gateway`;
const SECRET_QUERY = "gateway-argument-must-not-be-logged";
// The fake upstream answers every call with this text, so the log must never contain it.
const UPSTREAM_RESULT = "fixture result from gcp_query_logs";

/**
 * Two approvals under one OAuth client ID. Needs the dedicated fixture (GATEWAY_FIXTURE=1): the
 * example backend in gateway mode, with a loopback fake upstream and MCP_OAUTH_ENABLED=true.
 */
test.describe("gateway consent with two approvals for one client", () => {
  test.skip(process.env.GATEWAY_FIXTURE !== "1", "Requires the gateway fixture");

  test("each approval keeps its own subset, refresh keeps it, and revoking one leaves the other", async ({
    page,
    playwright,
  }) => {
    test.setTimeout(240000);
    const admin = {email: "admin@example.com", name: "Admin", password: "testpassword123"};
    const adminApi = await playwright.request.newContext({
      extraHTTPHeaders: {origin: "http://localhost:8082"},
    });
    const agent = await playwright.request.newContext();
    const adminToken = await signUpOrSignInBetterAuth(adminApi, admin);
    const adminHeaders = {authorization: `Bearer ${adminToken}`};
    const ownerApi = await newAuthApiContext(playwright);
    const owner = await signUpApiUser(ownerApi, {label: "gateway-owner"});
    const ownerId = await appUserIdFor(ownerApi, owner.bearer);

    const initial = await adminApi.get(`${GATEWAY_URL}/policy`, {headers: adminHeaders});
    expect(initial.status()).toBe(200);
    const saved = (await initial.json()).data as GatewayPolicy;
    const [logs, issues] = ["logs.read", "issues.read"].map(
      (key) => saved.catalog.find((grant) => grant.key === key)?.scope ?? ""
    );
    expect(logs).toBeTruthy();
    expect(issues).toBeTruthy();

    const clientId = await registerClient(agent, {
      grantTypes: ["authorization_code", "refresh_token"],
    });
    const policy = {
      apps: [{clientId, scopes: [logs, issues]}],
      enabledScopes: [logs, issues],
      machines: [],
      ownerIds: [ownerId],
      revision: saved.revision,
    };
    let revision = saved.revision;
    try {
      const save = await adminApi.post(`${GATEWAY_URL}/savePolicy`, {
        data: policy,
        headers: adminHeaders,
      });
      expect(save.status()).toBe(200);
      revision++;

      // Approve one subset in the browser through the hosted consent screen.
      const approveInBrowser = async (
        pending: PendingAuthorization,
        keep: string,
        drop: string
      ): Promise<TokenResponse> => {
        const redirect = await captureRedirect(page);
        await page.goto(pending.consentPath);
        // A signed-in browser goes straight to consent, so only sign in when login shows.
        const loginScreen = page.getByTestId("login-screen");
        await loginScreen.or(page.getByTestId("oauth-consent-screen")).first().waitFor();
        if (await loginScreen.isVisible()) {
          await signInOnConsentRoute(page, owner);
        }
        await page.getByTestId("oauth-consent-screen").waitFor({state: "visible"});
        await page.getByTestId(`oauth-consent-grant-${drop}`).click();
        await expect(page.getByTestId(`oauth-consent-grant-${drop}`)).toHaveAttribute(
          "aria-checked",
          "false"
        );
        await expect(page.getByTestId(`oauth-consent-grant-${keep}`)).toHaveAttribute(
          "aria-checked",
          "true"
        );
        await page.getByTestId("oauth-consent-approve-button").click();
        const code = (await redirect()).searchParams.get("code");
        expect(code).toBeTruthy();
        const token = await exchangeCode(agent, pending, code ?? "");
        expect(token.status).toBe(200);
        expect(token.body.scope).toBe(keep);
        expect(token.body.access_token).toBeTruthy();
        return token.body;
      };
      const names = async (bearer: string): Promise<string[] | undefined> =>
        (await callMcp(agent, bearer, "tools/list")).result?.tools?.map((tool) => tool.name);

      const firstGrant = await approveInBrowser(
        await startAuthorizationFor(agent, clientId),
        logs,
        issues
      );
      const original = firstGrant.access_token ?? "";
      expect(await names(original)).toEqual(["gcp_query_logs"]);

      // Refreshing the first approval keeps its subset: the new token still sees only logs.
      expect(firstGrant.refresh_token).toBeTruthy();
      const refreshed = await refreshAccessToken(agent, clientId, firstGrant.refresh_token ?? "");
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.scope).toBe(logs);
      const first = refreshed.body.access_token ?? "";
      expect(first).toBeTruthy();
      expect(first).not.toBe(original);
      expect(await names(first)).toEqual(["gcp_query_logs"]);

      const secondGrant = await approveInBrowser(
        await startAuthorizationFor(agent, clientId),
        issues,
        logs
      );
      const second = secondGrant.access_token ?? "";
      expect(await names(second)).toEqual(["sentry_search_issues"]);
      expect(await names(first)).toEqual(["gcp_query_logs"]);

      // Calls: one allowed, one hidden name refused.
      const ok = await callMcp(agent, first, "tools/call", {
        arguments: {query: SECRET_QUERY},
        name: "gcp_query_logs",
      });
      expect(ok.result?.isError).not.toBe(true);
      expect(JSON.stringify(ok.result?.content ?? [])).toContain(UPSTREAM_RESULT);
      const hidden = await callMcp(agent, first, "tools/call", {
        arguments: {query: SECRET_QUERY},
        name: "sentry_search_issues",
      });
      expect(Boolean(hidden.error) || hidden.result?.isError).toBe(true);

      // Revoke the first approval only.
      expect(await revokeToken(agent, clientId, first)).toBe(200);
      const revoked = await agent.post(`${OAUTH_API_URL}/mcp`, {
        data: {id: 1, jsonrpc: "2.0", method: "tools/list", params: {}},
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${first}`,
        },
      });
      expect(revoked.status()).toBe(401);
      expect(await names(second)).toEqual(["sentry_search_issues"]);

      // The request log records metadata only: no arguments, bearer or result.
      interface LogRow {
        oauthClientId?: string;
        outcome?: string;
        toolName?: string;
      }
      const fetchLog = async (): Promise<{raw: string; rows: LogRow[]}> => {
        const logResponse = await adminApi.get(`${OAUTH_API_URL}/admin/mcp-request-log`, {
          headers: adminHeaders,
          params: {limit: 100},
        });
        expect(logResponse.status()).toBe(200);
        const raw = await logResponse.text();
        const parsed = JSON.parse(raw) as {data?: LogRow[]};
        return {raw, rows: parsed.data ?? []};
      };
      // Log writes are fire-and-forget, so wait for the allowed call's row to land.
      await expect
        .poll(async () =>
          (await fetchLog()).rows.some(
            (row) => row.toolName === "gcp_query_logs" && row.oauthClientId === clientId
          )
        )
        .toBe(true);
      const {raw, rows} = await fetchLog();
      const allowedRows = rows.filter(
        (row) => row.toolName === "gcp_query_logs" && row.oauthClientId === clientId
      );
      expect(allowedRows).toHaveLength(1);
      expect(allowedRows[0].outcome).toBe("ok");
      expect(allowedRows[0].oauthClientId).toBe(clientId);
      // The hidden tool call must never be recorded as a success.
      // The denial warning itself is asserted in api/src/mcp/server.test.ts; here only this
      // client's persisted rows count, so rows from earlier runs cannot satisfy the checks.
      const hiddenRows = rows.filter(
        (row) => row.toolName === "sentry_search_issues" && row.oauthClientId === clientId
      );
      expect(hiddenRows.filter((row) => row.outcome === "ok")).toEqual([]);
      for (const row of hiddenRows) {
        expect(["tool_error", "exception"]).toContain(row.outcome ?? "");
      }
      expect(raw).not.toContain(SECRET_QUERY);
      expect(raw).not.toContain(UPSTREAM_RESULT);
      expect(raw).not.toContain("fixture result from");
      for (const secret of [original, first, second, firstGrant.refresh_token ?? ""]) {
        expect(secret).toBeTruthy();
        expect(raw).not.toContain(secret);
      }
    } finally {
      if (revision > saved.revision) {
        await adminApi.post(`${GATEWAY_URL}/savePolicy`, {
          data: {
            apps: [],
            enabledScopes: [],
            machines: [],
            ownerIds: [],
            revision,
          },
          headers: adminHeaders,
        });
      }
      await Promise.all([adminApi.dispose(), ownerApi.dispose(), agent.dispose()]);
    }
  });
});
