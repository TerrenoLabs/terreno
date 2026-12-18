---
title: Control which tools assistants can use
area: admin
audience: admin
platforms: [web]
questions:
  - How do I add another connection owner?
  - How do I give different apps different permissions?
  - How do I pause a connection?
screens:
  - "admin-frontend/src/widgets/GatewayScreens.tsx"
added: mcp-gateway
updated: mcp-gateway
---

# Control which tools assistants can use

## What it does

**MCP Gateway** lets admins choose who can connect an assistant and what each app may read or change. Owners decide which available permissions to grant each time they connect.

## How to use it

1. Open **Admin → MCP Gateway → Connections**. Find the MCP server by its address and choose **Edit**. Check individual tools or select **All tools** for that server, then **Save changes**. All tools includes writes. **Cancel** discards your edits.
2. Open **Owners**. Copy an account ID from **Users**, enter it in **User ID**, and select **Add owner**. Repeat for more accounts, then save.
3. Start connecting the assistant so it registers. In **OAuth apps**, verify the client ID and redirect address. Choose **Allow permission** for individual tools or **Pass all tools** for every enabled permission. Review any **Write** labels before saving.
4. Have the owner connect again, sign in and approve the permissions they want. Repeat for each app.
5. For automated work, open **Service tokens** instead. Match the token name and **Token ID** to the automation, then confirm that **User ID** belongs to an owner. Grant the minimum permissions and save.

**All tools** in Connections makes tools available for assignment on one server. **Pass all tools** for an app or service token includes enabled writes across servers and applies only to the selected app or token. Newly added tools need another grant. Owners must reconnect and approve added permissions. Service token changes take effect as soon as you save. Use **Clear permissions** and save to remove all access for one app or token.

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
