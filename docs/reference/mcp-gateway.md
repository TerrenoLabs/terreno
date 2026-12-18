# @terreno/mcp-gateway

Use one dedicated TerrenoApp to expose read and write tools from private HTTP MCP servers. See [admin setup](../user-guide/admin/mcp-gateway.md) for operating permissions and [MCP OAuth](../how-to/enable-mcp-oauth.md) for client registration and consent.

## Install

Install the package alongside a compatible Terreno API and admin console. In the host, register Better Auth before the policy router. Keep issuer, app-hosted consent URL, any curated schemas, trusted upstream URLs and credential resolvers in deployment code. An operator can enable, pause and assign each configured connection from the console. Secrets stay on the server.

```ts
import {createManagedGateway} from "@terreno/mcp-gateway/admin";
import {z} from "@terreno/api";

const gateway = createManagedGateway({
  userModel: User,
  issuer: "https://gateway.example.org",
  consentUrl: "https://app.example.org/oauth/consent",
  grants: [{
    scope: "prod.logs.read",
    label: "Search production logs",
    tools: [{
      name: "prod_logs",
      description: "Search redacted production logs",
      input: {query: z.string().min(1).max(500)},
      upstream: {
        url: "https://private.example.org/mcp",
        tool: "gcp_query_logs",
        bearer: getPrivateServiceToken,
      },
    }],
  }],
});
```

Spread `gateway.settings` into the TerrenoApp options, register `gateway.router` and add `gateway.customScreens` to AdminApp. See `example-backend/src/server.ts` for a complete host. Serve the existing TerrenoOAuthConsentScreen at the consent URL. The gateway replaces global MCP tools on this host. Keep the host's OAuth database isolated from other issuers. Dynamic registration can add a client, but it cannot give it access.

## Writes and upstream discovery

Set `access: "write"` on a grant containing any operation that can change data. Curated grants default to `read` for compatibility. Use separate grants for reads and writes so an owner can choose them independently. The gateway prefixes write labels with **Write** in the console and OAuth consent. Changing a read grant to write invalidates its old wire scope.

```ts
import {discoverGatewayGrants} from "@terreno/mcp-gateway";

const grants = await discoverGatewayGrants({
  url: "https://private.example.org/mcp",
  bearer: getPrivateServiceToken,
  prefix: "ops_",
  readOnlyTools: ["list_jobs"],
});
```

Pass this array as `grants` to either gateway constructor. Discovery follows `tools/list` pagination using the server credential. Each tool gets an independent `tool.<prefixed-name>` key. The prefix is optional and prevents collisions between servers. List only verified remote names in `readOnlyTools`. All other tools require write access, even if the upstream supplies a read-only hint. Only discover trusted servers. They supply the tool descriptions and schemas presented to clients.

Discovery snapshots the upstream when the host starts. The endpoint must be reachable and its object schemas must be convertible by Zod. Restart to refresh the catalog. A failed discovery rejects startup. For hosts that need to start offline, configure explicit grants instead. When a write times out, check the upstream state before retrying. The remote operation may have completed.

## Authorization

1. In **Connections**, an admin enables selected grants or chooses **Enable all connections**. The initial policy is empty.
2. In **Owners**, add eligible accounts. In **OAuth apps**, verify the registered client ID and destination and select permissions for each app.
   For a single app or service token, **Pass all tools** adds every currently enabled grant, including writes, to its draft. Save to apply. Existing paused permissions stay paused. **Clear permissions** removes every grant for that client, including paused grants. Neither action changes other clients. The server stores exact scopes, so a new tool needs a new assignment.
3. Each owner signs in and selects a nonempty subset on each connection. The server checks the request, client and account again at approval. Each authorization has its own refresh family.
4. For a machine, assign permissions in **Service tokens** by token ID. The verified token's user must also be an owner. Login sessions, legacy JWTs and OAuth client credentials cannot run gateway tools.
5. Every discovery and call intersects current policy with the approved scopes. Pausing and re-enabling a permission can restore existing unexpired approvals. Revoke the token or OAuth family for permanent disconnection.

Configuration is stored by issuer in MongoDB. GET `/mcp-gateway/policy` and POST `/mcp-gateway/savePolicy` are admin-only model actions. A stale revision returns 409. Service token metadata includes `tokenId`, `name` and `userId`. The console saves the token ID as the `clientId` of a machine grant. It never receives the bearer secret. Access changes affect subsequent requests, including on other instances.

The package derives the wire scope from the configured key plus a digest of the ordered tool names, upstream addresses, remote names and input schemas. Changed contracts require new app permissions and consent. Use a fresh key when changing the meaning of an existing tool, the data behind a URL or the privilege of an upstream identity. Use separate targets and credentials for distinct projects. Use upstream credentials with the minimum required privileges. Verify that any operation classified as read cannot change data.

For a custom policy, `createMcpGateway` from the package root accepts either `auth: {ownerIds, apps: [{clientId, scopes}]}` or `auth: {scopesForApp, scopesForServiceToken?}`. These options use catalog keys. The managed console stores exact versioned scopes. The optional service-token callback receives the verified user and token IDs.

## Transport and limits

HTTPS is required outside loopback. The proxy validates inputs against a local Zod schema, sends a fresh service bearer and calls only the configured tool. It forwards text results up to 1 MiB after decoding. Upstream failures return a generic tool error. Bound vendor queries and response sizes at the private service too. The SDK requests share a 10-second deadline. Set deadlines in any external token supplier. MCP request logging records outcomes without arguments. Denials of unavailable names log the actor without the requested arguments.

## Run the example

Set `MCP_GATEWAY_UPSTREAM` to the private MCP endpoint, `MCP_GATEWAY_BEARER` to its service token, `PUBLIC_API_URL` to the gateway origin and `MCP_OAUTH_CONSENT_URL` to the example web app's `/oauth/consent` URL. Start with `bun run dev`. With the upstream unset, the example keeps its ordinary MCP tools. At startup the example discovers all advertised tools. The seven known reads below retain their existing keys and bounded `query` input. Additional tools use the discovered schemas and require write access.

| Scope key | Upstream tool |
| --- | --- |
| logs.read | gcp_query_logs |
| issues.read | sentry_search_issues |
| metrics.read | gcp_query_metrics |
| errors.read | gcp_list_error_groups |
| services.read | gcp_list_cloud_run_services |
| deployments.read | vercel_list_deployments |
| builds.read | expo_list_builds |

The example declares contracts only. The [infra backend](https://github.com/TerrenoLabs/terreno/blob/master/docs/implementationPlans/infra-mcp.md) is a separate implementation. Run `bun run --cwd mcp-gateway smoke` after compilation for a local test with a private fixture.
