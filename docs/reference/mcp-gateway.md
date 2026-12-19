# @terreno/mcp-gateway

Use one dedicated TerrenoApp to expose read and write tools from private HTTP MCP servers. See [admin setup](../user-guide/admin/mcp-gateway.md) for operating permissions and [MCP OAuth](../how-to/enable-mcp-oauth.md) for client registration and consent.

## Deploy outside the monorepo

**No published API version supports this gateway yet.** The first compatible release will be the first lockstep tag containing PR #1818 (target **58.5.0** if this is the next minor release). The release tag determines the actual number. The branch still declares 58.4.3. The npm build of API 58.4.3 lacks `mcpToolProvider`, `mcpOAuth.consent.scopesFor` and the authenticated client and scope metadata. The gateway has no npm release at that version.

| Package | Minimum for this standalone setup |
| --- | --- |
| `@terreno/api` | First release containing #1818 |
| `@terreno/mcp-gateway` | Same exact release as API |
| `@terreno/admin-backend` | Same release for the supported admin configuration |
| `@terreno/admin-spa` | Same release, with the bundled gateway screens and scope picker |
| `@terreno/syncdb` | Same release for the session and request client |

Use matching `@terreno/admin-frontend` as well. Once released, install all six at the same exact tag. The following Bun commands build a pre-release host from the `mcp-gateway` checkout. Run them from the repository root. The SPA needs its web export in addition to the TypeScript build.

```bash
bun install --frozen-lockfile
bun run compile
(cd admin-spa && CI=1 bun run build:web)
out=$(mktemp -d "$HOME/gateway.XXXXXX")
mkdir "$out/packs"
for pkg in api jobs blocks ui syncdb admin-frontend admin-backend admin-spa mcp-gateway; do
  (cd "$pkg" && bun pm pack --destination "$out/packs") || exit 1
done
cd "$out"
node --input-type=module <<'JS'
import {readdirSync, writeFileSync} from "node:fs";
const dependencies = {mongoose: "9.7.4", zod: "4.4.3"};
for (const file of readdirSync("packs")) {
  const name = file.match(/^terreno-(.+?)-\d+\.\d+\.\d+.*\.tgz$/)[1];
  dependencies["@terreno/" + name] = "./packs/" + file;
}
writeFileSync("package.json", JSON.stringify({
  private: true, type: "module", dependencies, overrides: dependencies
}, null, 2));
JS
bun install
pwd
```

Keep `packs/` with this project. Bun replaces workspace references with version numbers when packing. The overrides route transitive dependencies back to the same local builds. Without them a second copy of API can register duplicate Mongoose models. Rebuild all packs together in a fresh directory when changing revisions.

### Standalone host

In the new directory, create a private `.env` with the values below. Supply a fresh random secret (for example from `openssl rand -hex 32`) and a dedicated upstream service credential. Use a separate Mongo database for each issuer. Terminate TLS for the public origin and forward its requests to the host on `PORT`. Keep the upstream bound to loopback.

```dotenv
PORT=4329
AUTH_PROVIDER=better-auth
BETTER_AUTH_URL=https://gateway.example.org
BETTER_AUTH_SECRET=replace-with-random-secret
MONGO_URI=mongodb://127.0.0.1:27017/amoeba_gateway?replicaSet=rs0
UPSTREAM_URL=http://127.0.0.1:4317/mcp
UPSTREAM_BEARER=replace-with-private-amoeba-token
```

Save the following as `host.ts`. Replace the example read and relay names with exact names from the upstream before deployment. The CLI provisions accounts locally. The server accepts email/password login and keeps public signup closed.

```ts
import {AdminApp} from "@terreno/admin-backend";
import {AdminSpaServeApp} from "@terreno/admin-spa";
import {BetterAuthApp, seedBetterAuthUser, TerrenoApp} from "@terreno/api";
import {discoverGatewayGrants} from "@terreno/mcp-gateway";
import {createManagedGateway} from "@terreno/mcp-gateway/admin";
import mongoose from "mongoose";

const required = (key: string): string => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing ${key}`);
  }
  return value;
};

const issuer = new URL(required("BETTER_AUTH_URL")).origin;
const command = process.argv[2];
const bootstrap = command === "bootstrap-admin";
const provision = bootstrap || command === "add-user";
await mongoose.connect(required("MONGO_URI"));
const User = mongoose.model("User", new mongoose.Schema({
  admin: {type: Boolean, default: false},
  betterAuthId: {type: String, unique: true},
  disabled: {type: Boolean, default: false},
  email: {type: String, required: true, unique: true},
  name: String,
  tokenEpoch: {type: Number, default: 0},
}));
const auth = new BetterAuthApp({
  config: {
    baseURL: issuer,
    enabled: true,
    secret: required("BETTER_AUTH_SECRET"),
    signUp: {mode: provision ? "open" : "closed"},
    trustedOrigins: [issuer],
  },
  userModel: User,
});

if (provision) {
  // This process never opens a listener.
  try {
    await User.init();
    if (bootstrap && await User.exists({admin: true})) {
      throw new Error("An admin already exists");
    }
    const email = required("ACCOUNT_EMAIL").trim().toLowerCase();
    const account = await seedBetterAuthUser({
      auth: auth.ensureAuth(),
      user: {email, name: email, password: required("ACCOUNT_PASSWORD")},
      userModel: User,
    });
    if (bootstrap) {
      await User.updateOne({_id: account._id}, {$set: {admin: true}});
    }
    console.info("Account ID", String(account._id));
  } finally {
    await mongoose.disconnect();
  }
} else {
  const bearer = required("UPSTREAM_BEARER");
  const grants = await discoverGatewayGrants({
    url: required("UPSTREAM_URL"),
    bearer: () => bearer,
    readOnlyTools: ["gcp_query_logs", "sentry_search_issues"],
    excludeTools: ["relay"],
    retry: {attempts: 6, initialDelayMs: 1000},
    prefix: "amoeba_",
  });
  const gateway = createManagedGateway({
    issuer,
    consentUrl: `${issuer}/console/oauth/consent`,
    grants,
    userModel: User,
  });
  new TerrenoApp({
    ...gateway.settings,
    legacyAuth: false,
    mcpOAuth: {
      ...gateway.settings.mcpOAuth,
      allowedRedirectHosts: ["claude.ai", "chatgpt.com"],
    },
    userModel: User,
  })
    .register(auth)
    .register(gateway.router)
    .register(new AdminApp({customScreens: gateway.customScreens}))
    .register(new AdminSpaServeApp({basePath: "/console", appConfig: {providers: ["email"], showOrganizationSwitcher: false}}))
    .start();
}
```

### First run

1. Run the bootstrap command below once, with the listener stopped. Record the printed Terreno account ID. To provision a separate owner, repeat with a different email and `add-user` in place of `bootstrap-admin`. The bootstrap command refuses to create another admin.
2. Start `bun host.ts`. Sign in at `/console` as the admin. Under **MCP Gateway → Connections**, find the server address, select **Edit**, check the desired tools and save changes. Under **Owners**, add the printed ID and save. Admin rights alone give no MCP access.
3. In Claude, start adding a custom connector for `https://gateway.example.org/mcp`. This registers a public OAuth client. Access stays blocked until an admin grants permissions. Open **OAuth apps** in another tab, verify the exact client ID and callback at `claude.ai`, select the required grants and save. The redirect allowlist also permits `chatgpt.com`. Each registration needs its own grant.
4. Resume or retry the connection as the owner. If the client registered again, verify the new ID before granting it. At `/console/oauth/consent`, check the destination, choose at least one permission and approve. Reads start selected. Writes require an explicit choice. Verify the connector lists only approved tools.

```bash
read -rsp "New account password: " password
ACCOUNT_EMAIL=admin@example.org ACCOUNT_PASSWORD="$password" bun host.ts bootstrap-admin
unset password
bun host.ts
```

`AdminApp({customScreens: gateway.customScreens})` advertises all four built-in screens through `/admin/config`. The SPA resolves them through the shared admin widget registry. No product frontend or separate screen imports are required. See the [admin policy API](../user-guide/admin/mcp-gateway.md#admin-policy-api) for automation or recovery.

## Curated grants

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

List every verified read by its original remote name, before adding the prefix. Use `excludeTools` for generic relays, arbitrary command runners and any tool that must never be offered by **Pass all tools**. Exclusions win over `readOnlyTools` and run before schema conversion. A relay left in discovery can change data even if its name sounds harmless. **Pass all tools includes enabled writes**. Keep exceptional relays on a separately controlled host or omit them entirely.

### Startup and catalog changes

Discovery and forwarding both accept plain HTTP only for `127.0.0.1`, `[::1]` and `localhost`. Use HTTPS elsewhere. Discovery runs once per host start. The default is one attempt. Set `retry: {attempts: 6, initialDelayMs: 1000}` for up to six attempts with delays of 1, 2, 4, 8 and 16 seconds. Each attempt has a ten-second deadline. Valid settings are 1–8 attempts and 1–30,000 ms initial delay, doubling up to 30 seconds. Invalid endpoint URLs fail immediately. Only credential lookup, connection and listing are retried. Each retry logs its attempt number and delay without the endpoint or bearer. Exhaustion or an incompatible input schema rejects startup. Use curated grants to start offline.

For systemd, put `After=network-online.target mongod.service amoeba.service` and `Wants=network-online.target mongod.service amoeba.service` in the gateway unit's `[Unit]` section, adjusting service names locally. Ordering does not guarantee readiness. Set `Restart=on-failure` and `RestartSec=30s` under `[Service]` for longer outages.

Restart to refresh the catalog. Adding a tool preserves unchanged grants and issues a separate disabled scope. Enable it, assign it to each intended app or token, and reconnect OAuth clients for new consent. Earlier **Pass all tools** selections never expand automatically. Removing or excluding a tool hides its scope from the active policy. Changing the target, name, normalized input schema or read/write classification changes the wire scope. Save the updated policy to discard stale grants before restoring an old contract. When a write times out, check the upstream state before retrying. The remote operation may have completed.

## Authorization

1. In **Connections**, select **Edit** on one MCP server. Check individual tools or **All tools** and save. All tools includes current writes on this server only. The initial policy is empty.
2. In **Owners**, add eligible accounts. In **OAuth apps**, verify the registered client ID and destination and select permissions for each app.
   For a single app or service token, **Pass all tools** adds every currently enabled grant, including writes, to its draft. Save to apply. Existing paused permissions stay paused. **Clear permissions** removes every grant for that client, including paused grants. Neither action changes other clients. The server stores exact scopes, so a new tool needs a new assignment.
3. Each owner signs in and selects a nonempty subset on each connection. The server checks the request, client and account again at approval. Each authorization has its own refresh family.
4. For a machine, assign permissions in **Service tokens** by token ID. The verified token's user must also be an owner. Login sessions, legacy JWTs and OAuth client credentials cannot run gateway tools.
5. Every discovery and call intersects current policy with the approved scopes. Pausing and re-enabling a permission can restore existing unexpired approvals. Revoke the token or OAuth family for permanent disconnection.

Each row in **Connections** represents one normalized MCP endpoint URL, including the path. The admin catalog exposes this URL as `endpoint`. Keep credentials in the bearer resolver and out of URLs. The editor shows how many tools are enabled. Clearing every tool pauses the server while retaining client assignments. **All tools** never grants access to future tools.

Managed discovery already creates one scope per tool. For a curated grant with multiple tools, `createManagedGateway` issues separate keys of the form `<grant key>.<tool name>` so an admin can enable each independently. If upgrading a bundled grant, reassign these permissions and reconnect OAuth clients. Existing single-tool keys and scopes are unchanged. The custom-policy constructor retains its configured grant boundaries.

Configuration is stored by issuer in MongoDB. GET `/mcp-gateway/policy` and POST `/mcp-gateway/savePolicy` are admin-only model actions. A stale revision returns 409. Service token metadata includes `tokenId`, `name` and `userId`. The console saves the token ID as the `clientId` of a machine grant. It never receives the bearer secret. Access changes affect subsequent requests, including on other instances.

The package derives the wire scope from the configured key plus a digest of the ordered tool names, upstream addresses, remote names and input schemas. Changed contracts require new app permissions and consent. Use a fresh key when changing the meaning of an existing tool, the data behind a URL or the privilege of an upstream identity. Use separate targets and credentials for distinct projects. Use upstream credentials with the minimum required privileges. Verify that any operation classified as read cannot change data.

For a custom policy, `createMcpGateway` from the package root accepts either `auth: {ownerIds, apps: [{clientId, scopes}]}` or `auth: {scopesForApp, scopesForServiceToken?}`. These options use catalog keys. The managed console stores exact versioned scopes. The optional service-token callback receives the verified user and token IDs.

## Transport and limits

HTTPS is required outside loopback. The proxy validates inputs against a local Zod schema, sends a fresh service bearer and calls only the configured tool. It forwards text results up to 1 MiB after decoding. Upstream failures return a generic tool error. Bound vendor queries and response sizes at the private service too. The SDK requests share a 10-second deadline. Forward the supplied abort signal to any credential fetch (for example, `bearer: signal => loadToken({signal})`). A supplier that ignores cancellation can keep working after the gateway times out. MCP request logging records outcomes without arguments. Denials of unavailable names log the actor without the requested arguments.

## Run the example

Gateway mode keeps the example's OAuth redirect allowlist, runtime OAuth switch and public service-token URL. It uses app-hosted consent for per-client scopes. The example's optional built-in CIMD consent flow is available only outside gateway mode.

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
