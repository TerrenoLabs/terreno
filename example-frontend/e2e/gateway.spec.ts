import {expect, test} from "./fixtures/test";
import {appUserIdFor} from "./helpers/authFlows";
import {signUpOrSignInBetterAuth} from "./helpers/betterAuthSession";
import {loginAs} from "./helpers/login";
import {
  callMcp,
  exchangeCode,
  OAUTH_API_URL,
  startAuthorization,
  startAuthorizationFor,
} from "./helpers/mcpOAuth";

interface Policy {
  ownerIds: string[];
  enabledScopes: string[];
  apps: {clientId: string; scopes: string[]}[];
  machines: {clientId: string; scopes: string[]}[];
  revision: number;
  catalog: {key: string; label: string; scope: string}[];
}

// Only the dedicated, seeded gateway fixture replaces the example app's default tool registry.
test.skip(process.env.GATEWAY_FIXTURE !== "1", "Requires a dedicated gateway fixture");

test("gateway enforces separate app and owner policies through consent and revocation", async ({
  page,
  playwright,
  consoleGuard,
}) => {
  test.setTimeout(240000);
  const admin = {email: "admin@example.com", name: "Admin", password: "testpassword123"};
  const owner = {email: "test@example.com", name: "Test", password: "testpassword123"};
  const api = await playwright.request.newContext({
    extraHTTPHeaders: {origin: "http://localhost:8082"},
  });
  const other = await playwright.request.newContext({
    extraHTTPHeaders: {origin: "http://localhost:8082"},
  });
  const agent = await playwright.request.newContext();
  const adminToken = await signUpOrSignInBetterAuth(api, admin);
  const otherToken = await signUpOrSignInBetterAuth(other, owner);
  const ownerIds = [await appUserIdFor(api, adminToken), await appUserIdFor(other, otherToken)];
  const url = `${OAUTH_API_URL}/mcp-gateway`;
  const headers = {authorization: `Bearer ${adminToken}`};
  const initial = await api.get(`${url}/policy`, {headers});
  expect(initial.status()).toBe(200);
  const saved: Policy = (await initial.json()).data;
  const denied = await other.get(`${url}/policy`, {
    headers: {authorization: `Bearer ${otherToken}`},
  });
  expect(denied.status()).toBe(405);
  const [logs, issues] = ["logs.read", "issues.read"].map(
    (key) => saved.catalog.find((grant) => grant.key === key)?.scope ?? ""
  );
  const catalogLabel = (scope: string): string =>
    saved.catalog.find((grant) => grant.scope === scope)?.label ?? "";
  const refused = await agent.post(`${OAUTH_API_URL}/oauth/register`, {
    data: {client_name: "Untrusted", redirect_uris: ["https://unlisted.example/callback"]},
  });
  expect(refused.status()).toBe(400);
  expect((await refused.json()).error).toBe("invalid_redirect_uri");
  const clients = [await startAuthorization(agent), await startAuthorization(agent)];
  let revision = saved.revision;
  const save = async (
    policy: Pick<Policy, "apps" | "ownerIds" | "machines" | "enabledScopes">
  ): Promise<void> => {
    const {apps, ownerIds, enabledScopes, machines} = policy;
    const result = await api.post(`${url}/savePolicy`, {
      data: {apps, enabledScopes, machines, ownerIds, revision},
      headers,
    });
    expect(result.status()).toBe(200);
    revision++;
  };
  const apps = clients.map(({clientId}, index) => ({clientId, scopes: [index ? issues : logs]}));
  const policy = {apps, enabledScopes: [logs, issues], machines: [], ownerIds};
  try {
    await save(policy);
    const stale = await api.post(`${url}/savePolicy`, {
      data: {...policy, revision: saved.revision},
      headers,
    });
    expect(stale.status()).toBe(409);
    const tokens: string[] = [];
    for (const [i, pending] of clients.entries()) {
      const session = i ? other : api;
      const credentials = {authorization: `Bearer ${i ? otherToken : adminToken}`};
      const requestUrl = `${OAUTH_API_URL}/oauth/authorize/${pending.requestId}`;
      const details = await session.get(requestUrl, {headers: credentials});
      const scope = apps[i].scopes[0];
      expect((await details.json()).data.scope).toBe(scope);
      const approval = await session.post(`${requestUrl}/approve`, {
        data: {scope},
        headers: credentials,
      });
      const code = new URL((await approval.json()).data.redirectUrl).searchParams.get("code");
      const token = await exchangeCode(agent, pending, code ?? "");
      expect(token.body.scope).toBe(scope);
      tokens.push(token.body.access_token ?? "");
    }
    const list = async (index: number): Promise<string[] | undefined> =>
      (await callMcp(agent, tokens[index], "tools/list")).result?.tools?.map((tool) => tool.name);
    expect(await list(0)).toEqual(["gcp_query_logs"]);
    expect(await list(1)).toEqual(["sentry_search_issues"]);
    await loginAs(page, admin);
    await page.goto("/admin/gateway-connections");
    await expect(page.getByTestId("gateway-connection-edit")).toHaveCount(1, {timeout: 60000});
    await page.getByTestId("gateway-connection-edit").click();
    await expect(page.getByTestId(`gateway-connection-toggle-${catalogLabel(logs)}`)).toBeVisible({
      timeout: 60000,
    });
    await page.goto("/admin/gateway-apps");
    await expect(
      page.getByTestId(`gateway-apps-scope-${clients[0].clientId}-${catalogLabel(logs)}`)
    ).toBeVisible({timeout: 60000});
    await page.goto("/admin/gateway-owners");
    await expect(page.getByTestId(`gateway-owner-${ownerIds[1]}`)).toBeVisible({timeout: 60000});
    // Another admin saves first, so this page holds a stale revision.
    await save(policy);
    await page.getByTestId(`gateway-owner-remove-${ownerIds[1]}`).click();
    const conflict = page.waitForResponse(
      (response) => response.url() === `${url}/savePolicy` && response.request().method() === "POST"
    );
    await page.getByTestId("gateway-save-button").click();
    expect((await conflict).status()).toBe(409);
    // Chromium puts the URL in the location field. The guard matches only the message text.
    consoleGuard.allow(
      /^Failed to load resource: the server responded with a status of 409 \(Conflict\)$/
    );
    await expect(page.getByTestId("gateway-message")).toContainText("Could not save");
    await page.reload();
    await expect(page.getByTestId(`gateway-owner-${ownerIds[1]}`)).toBeVisible({timeout: 60000});
    await page.getByTestId(`gateway-owner-remove-${ownerIds[1]}`).click();
    await page.getByTestId("gateway-save-button").click();
    await expect(page.getByTestId("gateway-message")).toHaveText("Changes saved");
    await page.reload();
    await expect(page.getByTestId(`gateway-owner-${ownerIds[0]}`)).toBeVisible({timeout: 60000});
    await expect(page.getByTestId(`gateway-owner-${ownerIds[1]}`)).toHaveCount(0);
    expect(await list(1)).toEqual([]);
    expect(await list(0)).toEqual(["gcp_query_logs"]);
    revision++;
    // Check both empty and populated service-token views without granting the token access.
    await page.goto("/admin/gateway-machines");
    await expect(page.getByTestId("gateway-machines-screen")).toBeVisible({timeout: 60000});
    await expect(page.getByText("No service tokens available.")).toBeVisible();
    const tokenUrl = `${OAUTH_API_URL}/mcp/service-tokens`;
    const created = await api.post(`${tokenUrl}/create`, {
      data: {name: "Gateway fixture"},
      headers,
    });
    expect(created.status()).toBe(200);
    const issued = await created.json();
    const tokenId = (issued.data ?? issued).id;
    try {
      await page.reload();
      await expect(page.getByText("Gateway fixture", {exact: true})).toBeVisible({timeout: 60000});
      await expect(page.getByText(`Token ID · ${tokenId}`)).toBeVisible();
      await expect(page.getByText(`User ID · ${ownerIds[0]}`)).toBeVisible();
      await page.goto("/admin/gateway-connections");
      await page.getByTestId("gateway-connection-edit").click();
      await page.getByTestId("gateway-connection-all").click();
      await page.getByTestId("gateway-save-button").click();
      await expect(page.getByTestId("gateway-message")).toHaveText("Changes saved");
      revision++;
      await page.goto("/admin/gateway-machines");
      await page.getByTestId(`gateway-machines-all-${tokenId}`).click();
      await expect(
        page.getByTestId(`gateway-machines-scope-${tokenId}-Write · save_note`)
      ).toContainText("Remove permission");
      await page.getByTestId("gateway-save-button").click();
      await expect(page.getByTestId("gateway-message")).toHaveText("Changes saved");
      revision++;
      const machine = (issued.data ?? issued).token;
      const visible = await callMcp(agent, machine, "tools/list");
      expect(visible.result?.tools).toHaveLength(saved.catalog.length);
      const write = {arguments: {text: "sample"}, name: "save_note"};
      const forbidden = await callMcp(agent, tokens[0], "tools/call", write);
      expect(Boolean(forbidden.error) || forbidden.result?.isError).toBe(true);
      expect((await callMcp(agent, machine, "tools/call", write)).result?.content).toEqual([
        {text: "Saved sample", type: "text"},
      ]);
      if (process.env.GATEWAY_SCREENSHOT) {
        await page.getByText("Gateway fixture", {exact: true}).scrollIntoViewIfNeeded();
        await page.screenshot({path: process.env.GATEWAY_SCREENSHOT});
      }
    } finally {
      const revoked = await api.post(`${tokenUrl}/${tokenId}/revoke`, {headers});
      expect(revoked.ok()).toBe(true);
    }
    // Removing one app's permission in the console takes effect for that app only.
    await page.goto("/admin/gateway-apps");
    const logsScope = page.getByTestId(
      `gateway-apps-scope-${clients[0].clientId}-${catalogLabel(logs)}`
    );
    const issuesScope = page.getByTestId(
      `gateway-apps-scope-${clients[1].clientId}-${catalogLabel(issues)}`
    );
    await expect(logsScope).toContainText("Remove permission", {timeout: 60000});
    await expect(issuesScope).toContainText("Remove permission");
    await logsScope.click();
    await expect(logsScope).toContainText("Allow permission");
    await expect(issuesScope).toContainText("Remove permission");
    await page.getByTestId("gateway-save-button").click();
    await expect(page.getByTestId("gateway-message")).toHaveText("Changes saved");
    revision++;
    expect(await list(0)).toEqual([]);
    const refusal = await callMcp(agent, tokens[0], "tools/call", {
      arguments: {query: "denied"},
      name: "gcp_query_logs",
    });
    expect(Boolean(refusal.error) || refusal.result?.isError).toBe(true);

    // A bulk app grant widens the choices at consent, never the existing OAuth token.
    await page.getByTestId(`gateway-apps-all-${clients[0].clientId}`).click();
    await page.getByTestId("gateway-save-button").click();
    await expect(page.getByTestId("gateway-message")).toHaveText("Changes saved");
    revision++;
    expect(await list(0)).toEqual(["gcp_query_logs"]);
    const pending = await startAuthorizationFor(agent, clients[0].clientId);
    const writeScope = saved.catalog.find((grant) => grant.key === "tool.save_note")?.scope;
    expect(writeScope).toBeTruthy();
    const approval = await api.post(
      `${OAUTH_API_URL}/oauth/authorize/${pending.requestId}/approve`,
      {
        data: {scope: writeScope},
        headers,
      }
    );
    expect(approval.ok()).toBe(true);
    const code = new URL((await approval.json()).data.redirectUrl).searchParams.get("code");
    const writer = await exchangeCode(agent, pending, code ?? "");
    tokens.push(writer.body.access_token ?? "");
    expect(await list(2)).toEqual(["save_note"]);
    expect(
      (
        await callMcp(agent, tokens[2], "tools/call", {
          arguments: {text: "approved"},
          name: "save_note",
        })
      ).result?.content
    ).toEqual([{text: "Saved approved", type: "text"}]);
  } finally {
    if (revision > saved.revision) {
      await save(saved);
    }
    await Promise.all([api.dispose(), other.dispose(), agent.dispose()]);
  }
});
