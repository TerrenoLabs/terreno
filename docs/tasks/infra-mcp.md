# Private infrastructure search

[Backend plan](../implementationPlans/infra-mcp.md) · [Gateway dependency](../plans/2026-12-14-mcp-gateway.md)

- [ ] T1. Scaffold `infra-mcp/` with SDK v2 stateless HTTP and a read-only GCP logs tracer through the gateway. Use ADC with viewer permissions. Prove direct callers fail and one allowed search returns redacted logs in `infra-mcp/e2e/smoke.ts`.
- [ ] T2. Complete the seven [initial search contracts](../reference/mcp-gateway.md#run-the-example), including Vercel deployments and Expo builds. Add remaining GCP observability and Sentry lookups from the catalog. Use a scoped Sentry token from secret storage. Test project isolation, caps, pagination, timeouts and vendor errors.
- [ ] T3. Extract shared Mongo query and schema logic from `mcp-server/src/local/tools/`. Bind a read-only URI and collection allow-list. Reject unsafe stages recursively. Verify both packages and add denied-call cases to the smoke.
- [ ] T4. Deploy private Cloud Run service with gateway-only invocation. Probe denied direct access and allowed scoped searches, document credential rotation and rollback, then package the backend.
- [ ] T5. Extend Expo with update and submission status and Vercel with project and runtime-log search. Isolate team tokens and restrict project lists to configured IDs. Test unknown and forbidden IDs return the same response.
