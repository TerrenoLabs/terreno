---
title: Control which tools assistants can use
area: admin
audience: admin
platforms: [web]
questions:
  - How do I add another connection owner?
  - How do I give different apps different permissions?
  - How do I add an MCP server?
  - Why can't I add an MCP server?
  - How do I sign in to an MCP server instead of pasting a token?
screens:
  - "admin-frontend/src/widgets/GatewayScreens.tsx"
  - "admin-frontend/src/widgets/GatewayConnectionForm.tsx"
added: mcp-gateway
updated: mcp-gateway-upstream-sign-in
---

# Control which tools assistants can use

## What it does

**MCP Gateway** lets admins choose who can connect an assistant and what each app may read or change. Owners decide which available permissions to grant each time they connect.

> [!WARNING]
> **Adding an MCP server gives every assistant you grant it a path to that server.** Only add servers you trust, with a credential that has the least access the work needs. The server's tool descriptions are shown to assistants as written, so a hostile server can try to steer them. If your gateway handles patient data or production systems, ask an engineer to lock connections to deployment config (`MCP_GATEWAY_CONNECTIONS=config`). The [gateway reference](../../reference/mcp-gateway.md#why-lock-connections-down) explains why.

## How to use it

1. Open **Admin → MCP Gateway → Connections**. Find the MCP server by its name or address and choose **Edit tools**. Check individual tools or select **All tools** for that server, then **Save changes**. All tools includes writes. **Cancel** discards your edits.
2. Open **Owners**. Copy an account ID from **Users**, enter it in **User ID**, and select **Add owner**. Repeat for more accounts, then save.
3. Start connecting the assistant so it registers. In **OAuth apps**, verify the client ID and redirect address. Choose **Allow permission** for individual tools or **Pass all tools** for every enabled permission. Review any **Write** labels before saving.
4. Have the owner connect again, sign in and approve the permissions they want. Repeat for each app.
5. For automated work, open **Service tokens** instead. Match the token name and **Token ID** to the automation, then confirm that **User ID** belongs to an owner. Grant the minimum permissions and save.

**All tools** in Connections makes tools available for assignment on one server. **Pass all tools** for an app or service token includes enabled writes across servers and applies only to the selected app or token. Newly added tools need another grant. Owners must reconnect and approve added permissions. Service token changes take effect as soon as you save. Use **Clear permissions** and save to remove all access for one app or token.

### Add an MCP server

1. Open **Admin → MCP Gateway → Connections** and select **Add MCP server**.
2. Enter a **Name** and the **Server URL** (the MCP endpoint, including its path).
3. Under **How the gateway signs in**, keep **Sign in to the server** for servers with a sign-in page, such as other Terreno MCP servers. For a server without one, choose **Access token** and paste the token the gateway should send.
4. Optionally set a **Tool prefix**. Left blank, the gateway adds the server's name (for example `linear_`) only when another server already has one of its tool names, and the server's card says which. Set the **Read-only tools** you have confirmed cannot change data, and **Excluded tools** that must never be offered, such as relays or command runners. Separate names with commas.
5. Select **Sign in**, or **Add server** for a token. **Sign in** opens the server's sign-in page in a new tab: sign in there and approve the gateway. When that page lists the server's tools with a checkbox each, uncheck any tool the gateway should never offer; the gateway only sees the tools you leave checked. The tab then says **Connected**, and Connections shows the server. If the tab didn't open, select **Open the sign-in page**.
6. The new server's tools start paused. Enable them as in step 1 above.

The gateway uses the server as the account you signed in with, for every app and service token you grant its tools. Sign in with an account that has only the access those tools need.

Tokens are stored encrypted and never shown again. The gateway renews a sign-in on its own. If the server ends it, for example after a password reset, the server's card says **The server ended this sign-in. Sign in again.** Select **Sign in again** on the card. Signing in again, or switching to a pasted token, pauses the server's tools: enable and grant them again, and owners must reconnect, because the new account may have different access.

To change a pasted token, select **Edit server** and enter a new one; leave the field blank to keep the current token. A new token or URL needs new grants and owners must reconnect. Use **Refresh tools** after the server adds or removes tools, and **Remove** to delete the server and every permission on it.

You can't add servers when:

- Connections shows *MCP servers on this gateway are set in deployment config*. Your engineers locked connections on purpose. Ask them to add the server in code.
- Connections says the gateway needs `MCP_GATEWAY_CREDENTIAL_KEY`. Ask an engineer to set the key so credentials can be encrypted.

### Admin policy API

Use this fallback from a signed-in admin session on the gateway origin, including when the UI is unavailable. An assistant's OAuth token cannot administer policy. On a standalone host, use the account ID printed during [account provisioning](../../reference/mcp-gateway.md#first-run) if there is no **Users** screen.

1. Read `GET /mcp-gateway/policy`. The response's `data` holds the current policy, `catalog`, registered `clients` and service `tokens`. Verify the destination, exact client ID and account ID before granting access.
2. Send `POST /mcp-gateway/savePolicy` with JSON containing exactly the five fields below. It replaces the whole policy. Preserve entries you want to keep. Each permission is the current `catalog[].scope` including its version suffix. A display label or short `key` cannot grant access.
3. The initial revision is 0. Each successful save returns the updated policy in `data` and increments the revision. On HTTP 409, fetch again, compare changes and reapply your edit. Never increment the revision locally or overwrite someone else's update.

| JSON field | Value |
| --- | --- |
| `revision` | Integer from the last read |
| `enabledScopes` | Array of enabled scope strings |
| `ownerIds` | Array of distinct active Terreno account IDs |
| `apps` | Array of `{clientId, scopes}` for registered public OAuth clients |
| `machines` | Same shape, using the service token's `tokenId` as `clientId` |

This browser example enables one read connection, adds an owner and grants one registered app that permission. Replace both IDs and the tool key after inspecting the GET response. Use a trusted browser session at the gateway origin.

```js
const ownerId = "REPLACE_WITH_ACCOUNT_ID";
const clientId = "REPLACE_WITH_REGISTERED_CLIENT_ID";
const response = await fetch("/mcp-gateway/policy");
if (!response.ok) throw new Error("Admin policy unavailable");
const {data: policy} = await response.json();
const grant = policy.catalog.find(g => g.key === "tool.amoeba_gcp_query_logs");
if (!grant || grant.access !== "read") throw new Error("Check the read connection");
if (!policy.clients.some(c => c.clientId === clientId)) throw new Error("Unknown client");
const add = (items, value) => [...new Set([...items, value])];
const apps = policy.apps.map(app => ({...app}));
const app = apps.find(a => a.clientId === clientId);
if (app) {
  app.scopes = add(app.scopes, grant.scope);
} else {
  apps.push({clientId, scopes: [grant.scope]});
}
const saved = await fetch("/mcp-gateway/savePolicy", {
  method: "POST",
  headers: {"Content-Type": "application/json"},
  body: JSON.stringify({
    revision: policy.revision,
    enabledScopes: add(policy.enabledScopes, grant.scope),
    ownerIds: add(policy.ownerIds, ownerId),
    apps,
    machines: policy.machines,
  }),
});
if (saved.status === 409) throw new Error("Reload the policy and review concurrent changes");
if (!saved.ok) throw new Error(`Policy save failed (${saved.status})`);
console.info("Saved revision", (await saved.json()).data.revision);
```

## Intended use

Give a support assistant access to issues while keeping log searches with the operations team. To pause access for everyone, edit the server in **Connections**, uncheck the tool and save. To pause the whole server, clear every checkbox. If only some tools are checked, click **All tools** once to select them all and again to clear them. Removing an owner stops their access. Restoring permission can restore an existing approval, so revoke the connection as well when access should end permanently.
