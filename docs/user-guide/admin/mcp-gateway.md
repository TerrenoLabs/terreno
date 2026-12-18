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

1. Open **Admin → MCP Gateway → Connections**. Check the service address and tool names, select **Enable connection** or **Enable all connections**, then **Save changes**.
2. Open **Owners**. Copy an account ID from **Users**, enter it in **User ID**, and select **Add owner**. Repeat for more accounts, then save.
3. Start connecting the assistant so it registers. In **OAuth apps**, verify the client ID and redirect address. Choose **Allow permission** for individual tools or **Pass all tools** for every enabled permission. Review any **Write** labels before saving.
4. Have the owner connect again, sign in and approve the permissions they want. Repeat for each app.
5. For automated work, open **Service tokens** instead. Match the token name and **Token ID** to the automation, then confirm that **User ID** belongs to an owner. Grant the minimum permissions and save.

**Pass all tools** includes enabled writes and applies only to the selected app or token. Newly added tools need another grant. Owners must reconnect and approve added permissions. Service token changes take effect as soon as you save. Use **Clear permissions** and save to remove all access for one app or token.

## Intended use

Give a support assistant access to issues while keeping log searches with the operations team. To pause access for everyone, open **Connections**, choose **Disable connection** and save. Removing an owner stops their access. Restoring permission can restore an existing approval, so revoke the connection as well when access should end permanently.
