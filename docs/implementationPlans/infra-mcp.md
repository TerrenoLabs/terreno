# Infrastructure search MCP backend

**Status:** Private backend scope for [#1090](https://github.com/TerrenoLabs/terreno/issues/1090)

Run `@terreno/infra-mcp` as a private, read-only MCP service. The [gateway](../plans/2026-12-14-mcp-gateway.md) is its sole client. The [original vendor research](infra-mcp-research.md) informs adapter choices. Its SDK and auth recommendations are historical.

## Boundary

An assistant connects to the gateway. The gateway authenticates the user, applies the connection’s grants and current policy, validates arguments and calls a configured upstream name. Only the backend holds vendor credentials. Deploy a separate backend and gateway service identity per resource boundary, such as a production project. Bind vendor targets in server config. Never accept arbitrary URLs, projects, databases or caller identities in tool arguments.

Require private ingress plus a verified gateway service identity on every MCP request, including initialize and discovery. On Cloud Run grant invocation to that service account alone and use a short-lived audience-bound ID token. No public fallback. Pin the target project in the adapter even when IAM is broader. A token for the gateway is invalid here.

## Search catalog

Implement the [seven gateway search contracts](../reference/mcp-gateway.md#run-the-example) first, including Expo builds and Vercel deployments. Each takes a bounded query string. Implement the remaining detailed lookups below behind fresh scopes. No vendor SDK belongs in the gateway.

| Integration | Tools |
|---|---|
| gcp | `gcp_query_logs`, `gcp_list_log_names`, `gcp_query_metrics`, `gcp_list_error_groups`, `gcp_list_cloud_run_services`, `gcp_get_cloud_run_service` |
| sentry | `sentry_search_issues`, `sentry_get_issue`, `sentry_list_issue_events`, `sentry_get_event` |
| mongo | `mongo_list_collections`, `mongo_collection_schema`, `mongo_find`, `mongo_aggregate` (read-only stages; `$out`/`$merge` rejected; executed on the read-only connection) |

GCP tools call the Cloud Logging/Monitoring/Error Reporting/Cloud Run Admin APIs via ADC. Sentry tools call the Sentry REST API. Extract the Mongo read-query and schema helpers from `mcp-server/src/local/tools/databaseQuery.ts` and `databaseSchema.ts` into a shared module. Run them against the configured read URI.

Use distinct gateway scopes per resource and vendor such as `prod.logs.read`, `prod.sentry.read` and `prod.mongo.read`. Configure the gateway with matching strict input schemas and stable, prefixed public names. Cap page size, time range, query duration and response bytes. Return text with redacted fields. Use opaque cursors bound to the query and target. Do not log raw filters or result bodies.

## Acceptance

1. Without the gateway service identity, discovery and calls fail before vendor access.
2. Approving only logs hides Sentry and Mongo. Calling either by name produces zero vendor requests.
3. An allowed query returns a bounded redacted page for the configured target. Cross-project arguments fail validation.
4. A read-only Mongo account and stage allow-list independently prevent writes, including nested pipelines. Vendor failures expose no secrets.

## E2E tests

| ID | Spec or flow | Layer | Proves | Written in |
| --- | --- | --- | --- | --- |
| I1 | infra-mcp/e2e/smoke.ts | smoke | gateway to private service with fake vendors, direct access refused, grants enforced and redaction | T1, T2, T3 |

## Regression cases

None — exercise service IAM with an automated staging probe and vendor adapters with fixtures.

## User guide

None — no new example app behavior. Publish operator configuration with the package.

## Design

None — backend tools only.

## Changed from plan

The [task list](../tasks/infra-mcp.md) replaces the phases in the [original standalone plan](https://github.com/TerrenoLabs/terreno/blob/80baf90278a1142987cb6cc2c6ffc7dbed0a7435/docs/implementationPlans/infra-mcp.md). Login, grants, machine access, audit and proxy transport belong to the gateway and host. The gateway supports separately scoped writes for other upstreams. This backend only exposes searches, including when an admin selects **Pass all tools**. Expo/EAS and Vercel are search only. Keep existing agent credentials until staging proves parity, then retire them separately.
