# @terreno/mcp-gateway

Use one dedicated TerrenoApp to expose read and write tools from private HTTP MCP servers. See [admin setup](../user-guide/admin/mcp-gateway.md) for operating permissions and [MCP OAuth](../how-to/enable-mcp-oauth.md) for client registration and consent.

> [!WARNING]
> **By default, any admin can add MCP servers to this gateway from the console.** An admin who adds a server picks its URL and credential, and every tool it lists becomes available to grant to assistants. On a gateway in front of production data, PHI or anything with write access, **lock connections to deployment config**: set `MCP_GATEWAY_CONNECTIONS=config` on every instance. See [Choose who manages connections](#choose-who-manages-connections) for why and how.

## Choose who manages connections

A *connection* is one upstream MCP server: its URL, the credential the gateway sends to it, and the tools it lists. The gateway supports two modes. Owners, OAuth app grants, service token grants and per-tool enable and pause work the same in both.

| Mode | Who adds and changes servers | How to choose it |
| --- | --- | --- |
| **Admin-managed** (default) | Admins, from **MCP Gateway → Connections** in the console. Servers from deployment code (`grants`) are also served. | Leave `MCP_GATEWAY_CONNECTIONS` unset. Set `MCP_GATEWAY_CREDENTIAL_KEY`. |
| **Locked to deployment config** | Engineers only, through code review and a deploy. The console can still enable, pause and grant tools, but cannot add, edit or remove servers. | `MCP_GATEWAY_CONNECTIONS=config`, or `connections: "config"` in `createManagedGateway`. |

### Why lock connections down

Admin-managed connections are convenient for a small team running internal tools. Lock them to deployment config when any of these apply:

1. **An admin account is a smaller target than your deploy pipeline.** With admin-managed connections, one phished or hijacked admin session can add a server the attacker controls. Its tool descriptions and input schemas reach every connected assistant, which is a direct prompt-injection channel, and its write tools receive whatever data assistants send them. In config mode the same change needs a reviewed commit and a deploy.
2. **The gateway can reach things the admin cannot.** The gateway makes the outbound request, from inside your network. An admin-entered URL can point at internal hostnames over https, and at `localhost` over http outside `NODE_ENV=production`. Config mode limits outbound targets to URLs an engineer wrote down.
3. **Secrets belong in your secret manager.** Admin-managed credentials live in MongoDB, encrypted with one key from the environment. Anyone with that key and a database dump has every upstream credential. Config mode keeps credentials in the bearer resolver, which can read Secret Manager, Vault or a workload identity and never stores them.
4. **Compliance and audit.** For HIPAA, SOC 2 or similar programs, a change to which systems can reach PHI usually needs review and a durable record. Config mode gives you both through pull requests. Admin-managed changes are recorded only by the policy revision counter and your request logs.
5. **Upstream privilege.** A credential pasted into the console is often a person's token with broad access. Config mode makes it natural to issue a dedicated, least-privilege service identity per upstream.

The environment variable can only tighten the mode. With `MCP_GATEWAY_CONNECTIONS=config` set, a host that passes `connections: "admin"` still runs locked. An unknown value, such as `locked`, stops the host at startup rather than leaving connections open. In config mode the gateway does not load servers stored by an earlier admin-managed run. They stay in MongoDB, unused, until you remove them or unlock.

### Set up admin-managed connections (default)

1. Generate a key and store it in your secret manager, never in the repository:

   ```bash
   openssl rand -hex 32
   ```

2. Set it on every gateway instance as `MCP_GATEWAY_CREDENTIAL_KEY` (64 hex characters, or 32 bytes as base64). Without it the console explains that the key is missing and refuses to save servers (HTTP 503). Pass `credentialKey` to `createManagedGateway` to supply it from code instead.
3. Leave `MCP_GATEWAY_CONNECTIONS` unset. `grants` becomes optional, so a host can start with no servers at all.
4. Sign in as an admin and open **MCP Gateway → Connections → Add MCP server**. Enter a name and the server URL including its path. Under **How the gateway signs in**, keep **Sign in to the server** (OAuth, below) or choose **Access token** and paste the bearer the gateway should send. Optionally set a tool prefix, the remote names of tools you verified as read-only, and tools to exclude.
5. Select **Sign in** or **Add server**. The gateway lists the server's tools before storing anything. If listing fails, nothing is saved and the form shows the reason. New tools start paused. Enable them, then grant them as described in [Authorization](#authorization).

### Sign in to an upstream server with OAuth

A server that is itself an MCP OAuth authorization server, such as one from the [MCP server scaffold](../how-to/create-an-mcp-server.md) or any other `TerrenoApp` with `mcpOAuth`, needs no pasted token. The gateway acts as an OAuth client of it:

1. The admin selects **Sign in**. `POST /mcp-gateway/startConnectionSignIn` reads the server's protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414), registers the gateway as a public client at the server's `registration_endpoint` (RFC 7591), and returns the authorization URL with PKCE `S256`, `state` and `resource` set to the server's MCP URL (RFC 8707). The registered client is stored per authorization server and reused, so repeated sign-ins don't use up the upstream's registration cap.
2. The console opens that URL in a new tab. The admin signs in to the upstream and approves on its consent page.
3. The upstream redirects to `{issuer}/mcp-gateway/oauthCallback`. The callback trusts only the `state` (single use, 10 minutes, stored as a SHA-256 hash), exchanges the code with the PKCE verifier, checks the `iss` parameter (RFC 9207), lists the server's tools with the new token, and saves the connection. The tab shows **Connected to …**; the console polls `connectionSignInStatus` and closes the form.
4. Before every upstream call the gateway uses the stored access token, refreshing it with the refresh token when it has less than a minute left.

What to know:

- **Choose tools on the upstream's consent page.** The gateway asks for every scope the server advertises. A server with `mcpOAuth.grants: "perTool"`, the [MCP server scaffold](../how-to/create-an-mcp-server.md)'s default, shows one checkbox per tool there, and the gateway lists and serves only the tools left checked. Tools the server adds later aren't in the grant: **Refresh tools** won't show them until you select **Sign in again** and check them. A server on the `readWrite` preset offers only **Read your data** and **Change your data**. The upstream's "Read only" label is not carried over: like every discovered tool, a tool stays a write in the gateway until you list it under **Read-only tools**.
- **The gateway calls the server as the account that signed in**, for every app and service token granted that server's tools. Sign in with an account, or a dedicated service account, that has only the access the tools need.
- **Tokens are stored like pasted credentials:** encrypted with `MCP_GATEWAY_CREDENTIAL_KEY`, bound to the connection, never returned.
- **Refreshing a token does not change scopes.** Apps keep their grants across refreshes. Signing in again, or switching between OAuth and a pasted token, counts as a new credential and needs new grants, because the new account may have different access.
- **Refreshes are safe across instances.** Terreno servers rotate refresh tokens and end the whole grant when a used one comes back. One instance at a time holds a 20-second refresh lease on the connection row; the others wait and read the new token.
- **When the upstream ends the grant** (a revoked token, a password reset, an expired refresh token), the connection shows **The server ended this sign-in. Sign in again.** and its tool calls fail. The server and its tools stay listed. Select **Sign in again** on the card; afterwards its tools are paused until you enable and grant them again, as with any new credential.
- **Editing a signed-in server** keeps its tokens. Changing its URL needs a new sign-in, because the tokens are bound to the old URL.
- **The callback must be reachable by the admin's browser**, and the upstream must accept it as a redirect URI: https, or http on loopback during development. Set `oauthRedirectUri` on `createManagedGateway` when the gateway's public URL differs from `issuer`. An upstream that restricts `mcpOAuth.allowedRedirectHosts` must list the gateway's host; one with `dynamicClientRegistration: false` can't be signed in to, so use an access token.
- **Discovered endpoints are checked.** Metadata, registration and token requests go only to https URLs (or loopback http when loopback servers are allowed), never follow redirects, and time out after 8 seconds, so a server's metadata can't point the gateway at internal hosts.

Rules for admin-managed servers:

- **Credentials are write-only.** This covers pasted tokens and OAuth tokens alike. They are encrypted with AES-256-GCM, bound to the connection's ID, and never returned by any endpoint. To rotate, edit the server and enter a new credential. Leave the field blank to keep the stored one.
- **A new credential or URL means new consent.** It changes the wire scope of every tool on that server, so each app and service token needs a new grant and OAuth clients must reconnect. Renaming the server or excluding tools keeps the other tools' scopes. A new prefix renames every tool, and moving a tool between read-only and write changes its scope, so both need new grants.
- **The tool list is a snapshot.** Use **Refresh tools** after the upstream changes. The gateway never lists tools on its own.
- **URLs** must be https, or http on `localhost`, `127.0.0.1` or `[::1]`. Loopback is refused when `NODE_ENV=production` unless the host passes `allowLoopbackConnections: true`. URLs cannot carry credentials, a query or a fragment.
- **Clashing tool names get the server's name as a prefix.** When you leave **Tool prefix** blank, the gateway checks the server's tools against every tool already served, from other servers and from deployment config. If any name is already taken, every tool on the new server is served as `<server name>_<tool>`, for example `linear_prod_search` for a server named "Linear (prod)". The prefix is lowercase, joins words with `_`, falls back to `server_` for a name with no letters or digits, and is at most 32 characters. The console says which tools clashed and with which server.
  - The gateway chooses a prefix when you save a server or sign in to it, never on **Refresh tools**. A refresh that finds a new clash is refused and names the tools, because renaming a running server's tools changes their wire scopes and every app would need a new grant. Set a prefix or exclude the tools, then save.
  - The chosen prefix stays when the clash goes away or the server is renamed, so tool names do not change under apps. Type a prefix to replace it.
  - A prefix you type always wins. If it, or the chosen prefix, still clashes (two servers both named "Linear"), the save is refused with the clashing names.
  - Config-locked gateways (`MCP_GATEWAY_CONNECTIONS=config`) do not choose prefixes: set `prefix` in code, and a duplicate name still stops the gateway at startup.
- **Every instance picks up changes.** The saving instance reloads at once. Other instances check MongoDB every 15 seconds and before every policy decision, so a new server's scopes can take up to 15 seconds to be accepted by the OAuth endpoints of another instance.
- **Changing the key** makes stored credentials unreadable. Those servers show **Credential cannot be decrypted with the current key** and serve no tools until an admin re-enters the credential.

### Lock connections to deployment config

1. Declare every server in code, as in [Curated grants](#curated-grants) or [Writes and upstream discovery](#writes-and-upstream-discovery). Resolve credentials in `bearer` from your secret manager. `grants` must not be empty: the host refuses to start without at least one.
2. Set `MCP_GATEWAY_CONNECTIONS=config` on every instance, for example in the Cloud Run service or systemd unit. Also pass `connections: "config"` in code if you want the lock to survive a missing variable.
3. `MCP_GATEWAY_CREDENTIAL_KEY` is not needed. Remove it if nothing else uses it.
4. Deploy and open **Connections**. It shows *MCP servers on this gateway are set in deployment config* and no **Add MCP server** button. `saveConnection`, `refreshConnection` and `deleteConnection` return 403.

To move an admin-managed gateway to config mode, copy each server's URL, prefix and tool lists into code, issue a fresh credential for it in your secret manager, deploy with the variable set, then re-grant the tools and have OAuth clients reconnect. The wire scopes differ between modes.

### Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `MCP_GATEWAY_CONNECTIONS` | unset (admin-managed) | `config` locks connections to deployment code. `admin` is accepted and changes nothing. Any other value fails startup. |
| `MCP_GATEWAY_CREDENTIAL_KEY` | unset | 32-byte key, as 64 hex characters or base64, that encrypts admin-entered credentials. Required to save servers in admin-managed mode. |

`createManagedGateway` returns `connectionsMode` (the mode after applying the environment) and `refresh()` (reload stored servers now). `GET /mcp-gateway/policy` adds `connectionsMode`, `credentialStorage` (whether a key is set) and `connections` (`id`, `name`, `url`, `prefix` (what the admin typed), `toolPrefix` (what tools are served under), `prefixClashes` (`{tool, server}` that made the gateway choose `toolPrefix`), `readOnlyTools`, `excludeTools`, `hasCredential`, `toolCount`, `discoveredAt`, `error`). Catalog entries from a console server carry its `connectionId`. The admin-only actions are `POST /mcp-gateway/saveConnection` (`{id?, name, url, credential?, prefix?, readOnlyTools?, excludeTools?}`; `credential` is required for a new server), `POST /mcp-gateway/refreshConnection` (`{id}`) and `POST /mcp-gateway/deleteConnection` (`{id}`). Each returns the updated policy. Request logging redacts the `credential` field.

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
# This host exposes an internal ops server, so lock connections to this file.
MCP_GATEWAY_CONNECTIONS=config
```

To let admins add servers from the console instead, drop `MCP_GATEWAY_CONNECTIONS`, set `MCP_GATEWAY_CREDENTIAL_KEY` (from `openssl rand -hex 32`) and read [Why lock connections down](#why-lock-connections-down) first.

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

Install the package alongside a compatible Terreno API and admin console. In the host, register Better Auth before the policy router. Keep issuer, app-hosted consent URL, any curated schemas, trusted upstream URLs and credential resolvers in deployment code. An operator can enable, pause and assign each configured connection from the console. Secrets stay on the server. Unless you [lock connections](#lock-connections-to-deployment-config), admins can also add servers of their own next to these.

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

1. In **Connections**, select **Edit tools** on one MCP server (add one first with **Add MCP server** in admin-managed mode). Check individual tools or **All tools** and save. All tools includes current writes on this server only. The initial policy is empty.
2. In **Owners**, add eligible accounts. In **OAuth apps**, verify the registered client ID and destination and select permissions for each app.
   For a single app or service token, **Pass all tools** adds every currently enabled grant, including writes, to its draft. Save to apply. Existing paused permissions stay paused. **Clear permissions** removes every grant for that client, including paused grants. Neither action changes other clients. The server stores exact scopes, so a new tool needs a new assignment.
3. Each owner signs in and selects a nonempty subset on each connection. The server checks the request, client and account again at approval. Each authorization has its own refresh family.
4. For a machine, assign permissions in **Service tokens** by token ID. The verified token's user must also be an owner. Login sessions, legacy JWTs and OAuth client credentials cannot run gateway tools.
5. Every discovery and call intersects current policy with the approved scopes. Pausing and re-enabling a permission can restore existing unexpired approvals. Revoke the token or OAuth family for permanent disconnection.

Each row in **Connections** represents one admin-added server, or one normalized MCP endpoint URL, including the path, for servers from deployment config. The admin catalog exposes this URL as `endpoint`. Keep credentials in the bearer resolver and out of URLs. The editor shows how many tools are enabled. Clearing every tool pauses the server while retaining client assignments. **All tools** never grants access to future tools.

Managed discovery already creates one scope per tool. For a curated grant with multiple tools, `createManagedGateway` issues separate keys of the form `<grant key>.<tool name>` so an admin can enable each independently. If upgrading a bundled grant, reassign these permissions and reconnect OAuth clients. Existing single-tool keys and scopes are unchanged. The custom-policy constructor retains its configured grant boundaries.

Configuration is stored by issuer in MongoDB. GET `/mcp-gateway/policy` and POST `/mcp-gateway/savePolicy` are admin-only model actions. A stale revision returns 409. Service token metadata includes `tokenId`, `name` and `userId`. The console saves the token ID as the `clientId` of a machine grant. It never receives the bearer secret. Access changes affect subsequent requests, including on other instances.

The package derives the wire scope from the configured key plus a digest of the ordered tool names, upstream addresses, remote names and input schemas. Changed contracts require new app permissions and consent. Use a fresh key when changing the meaning of an existing tool, the data behind a URL or the privilege of an upstream identity. Use separate targets and credentials for distinct projects. Use upstream credentials with the minimum required privileges. Verify that any operation classified as read cannot change data.

For a custom policy, `createMcpGateway` from the package root accepts either `auth: {ownerIds, apps: [{clientId, scopes}]}` or `auth: {scopesForApp, scopesForServiceToken?}`. These options use catalog keys. The managed console stores exact versioned scopes. The optional service-token callback receives the verified user and token IDs.

## Transport and limits

HTTPS is required outside loopback. The proxy validates inputs against a local Zod schema, sends a fresh service bearer and calls only the configured tool. It forwards text results up to 1 MiB after decoding. Upstream failures return a generic tool error. Bound vendor queries and response sizes at the private service too. The SDK requests share a 10-second deadline. Forward the supplied abort signal to any credential fetch (for example, `bearer: signal => loadToken({signal})`). A supplier that ignores cancellation can keep working after the gateway times out. MCP request logging records outcomes without arguments. Denials of unavailable names log the actor without the requested arguments.

## Run the example

Gateway mode keeps the example's OAuth redirect allowlist, runtime OAuth switch and public service-token URL. It uses app-hosted consent for per-client scopes. The example's optional built-in CIMD consent flow is available only outside gateway mode.

Set `MCP_GATEWAY=true` to run the example as a gateway with no configured server, and add servers from the console (set `MCP_GATEWAY_CREDENTIAL_KEY` too). Or set `MCP_GATEWAY_UPSTREAM` to the private MCP endpoint, `MCP_GATEWAY_BEARER` to its service token, `PUBLIC_API_URL` to the gateway origin and `MCP_OAUTH_CONSENT_URL` to the example web app's `/oauth/consent` URL. Start with `bun run dev`. With the upstream unset, the example keeps its ordinary MCP tools. At startup the example discovers all advertised tools. The seven known reads below retain their existing keys and bounded `query` input. Additional tools use the discovered schemas and require write access.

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
