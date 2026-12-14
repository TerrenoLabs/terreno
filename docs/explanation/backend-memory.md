# Backend startup memory

The example's Vercel entry calls the same server builder as the long-running API.
It skips the in-process jobs worker and harness start, but still imports the
application routes and registers plugins. Forwarding individual paths to that
entry repeats most of the startup work in each function.

## Startup budget and CI

Run from `example-backend` after workspace compilation.

```sh
bun run e2e:memory
bun run e2e:memory --soak
```

The [workflow](../../.github/workflows/backend-memory.yml) runs on pushes to
`master` that touch the listed entry points, server composition, package manifests,
transport or worker infrastructure, or the test itself. It also runs manually and
Mondays at 16:17 UTC. Only scheduled runs send results to `SLACK_WEBHOOK_URL`,
including partial results and the run link on failure.

The driver starts three fresh processes per service against a temporary MongoDB
replica set. As in other smoke tests, setting `TERRENO_TEST_MONGODB_URI` uses an
external server and leaves a uniquely named database there. Clients run outside the
measured processes. The check fails above **128 MiB mean startup RSS for authenticated
Todos**. The full API and worker are reported separately and exceed this budget.
The budget excludes the auth service and MongoDB. It measures neither peak RSS nor
steady-state capacity.

| Process | Measurement point | Before, MiB | After, MiB | Three samples after |
| --- | --- | ---: | ---: | --- |
| Standard API with worker and harness | First healthy response | 231.8 | 219.2 | 198.7, 228.1, 230.7 |
| Authenticated Todos | First successful owner-filtered list | 87.7 | 84.0 | 84.2, 82.4, 85.3 |
| Standalone jobs worker | Mongo poll loop started | 195.3 | 158.8 | 156.8, 158.8, 160.8 |

These runs compare the same test before and after deferring optional dependencies,
using Bun 1.4.4 on macOS arm64 in development. The samples overlap for the API
and Todos. Use repeated runs on the same host to assess small changes.

The backend image builds with `bun build --compile --minify-whitespace`. A local
binary built with that command averaged 229.1 MiB at the first healthy response
versus 264.3 MiB from the same code without whitespace removal, measured with
`ps`. The compiled bundle still contains optional SDKs. Startup can differ from
the source run, especially with production tracing, credentials and Linux containers.

## What Bun counts on macOS

The E2E driver uses `process.memoryUsage().rss`. On macOS arm64 with Bun 1.4.4,
this value tracked the physical footprint from `footprint`. The resident set
from `ps -o rss=` also included pages the OS could reclaim. Keep comparisons
on the same platform and use the same counter.

In a separate probe of the standard API, an external client requested `/health`.
The probe then waited 500 ms, forced GC, waited three seconds and collected
again. Each row averages three fresh processes against a local replica set.
All values are MiB.

| Runtime setting | First health, Bun rss | First health, ps RSS | After GC, Bun rss | After GC, heapUsed |
| --- | ---: | ---: | ---: | ---: |
| Default | 233.0 | 268.4 | 218.8 | 78.7 |
| `--smol` | 226.1 | 261.3 | 210.3 | 78.4 |
| `MIMALLOC_PURGE_DELAY=0` | 180.9 | 270.7 | 170.8 | 78.5 |
| `BUN_JSC_useJIT=false` | 143.2 | 178.4 | 140.3 | 71.3 |

The earlier 64.8 MiB heap sample came before `TerrenoApp.build()`. At the
later checkpoint, the default heap included 35.0 MiB of external memory.
Adding that counter again would double count it.

In one default memory map, macOS attributed 202 MiB of a 221 MiB footprint to
`App-Specific Tag 1`, a broad category that overlaps the heap. Generated JIT
code occupied 6.8 MiB. Disabling JIT also changed allocations in the larger
category. Immediate purging moved about 54 MiB into reclaimable pages in the
paired maps, which explains why the two process counters responded differently.
These experiments leave the application and CI runtime settings unchanged.

With both environment variables set in the E2E driver's child environment,
the standard API averaged 107.2 MiB versus 217.1 MiB by default. Authenticated
Todos averaged 46.8 versus 77.5 MiB and the standalone worker averaged 70.5
versus 157.3 MiB. All three-process averages use Bun's counter. A separate
three-start probe with both settings measured 111.3 MiB in Bun and 181.9 MiB
resident at first health. A 128 MiB Linux container still needs its own test.

The tradeoff was visible on `/auth/me`. Two local runs per configuration,
each with 20 warmups and 100 sequential authenticated requests, had median
latencies of 1.54 and 1.75 ms by default versus 3.28 and 3.47 ms with both
settings. Measure concurrent traffic before adopting either setting.

## Cloud Run preview comparison

On December 14, 2026, four private services ran the same compiled PR 1815
example image in us-central1. Each had one vCPU, 1 GiB and a one-instance
limit. The image predates the local dependency changes. Playwright routed
the existing Netlify preview's API requests to each service. All four showed
the test user's Todos after login.

| Setting | First full minute of traffic, MiB | Mixed p50, ms | Mixed p95, ms | Requests/s |
| --- | ---: | ---: | ---: | ---: |
| Default | 290 | 126 | 366 | 23.5 |
| Immediate purge | 276 | 204 | 670 | 14.3 |
| JIT off | 204 | 314 | 760 | 10.9 |
| Both | 199 | 336 | 1,132 | 8.9 |

Memory is the Cloud Monitoring `run.googleapis.com/container/memory/usage`
distribution mean for the 23:00–23:01 UTC read test. It cannot resolve the
first healthy response or a startup peak. Latencies are client measurements
from a separate run on fresh revisions. Four concurrent clients per service
each performed 12 cycles of create, read, update, verify, session check and
delete against a shared test database. All 288 requests per service succeeded.
An earlier run reached the rate limit and was excluded. The measured request
rate depends on client distance and concurrency. A shorter repeat with one
service tested at a time, four clients and 144 requests per service yielded
10.8, 9.2, 10.0 and 10.2 requests/s in table order. The default was fastest
in both runs, but the size of the difference varied substantially.

In the first browser pass, clicking sign-in to seeing a specific Todo took
1.84, 1.86, 1.93 and 2.43 seconds in table order. These are single observations
through the Playwright proxy. Later browser runs overlapped the rate limit
or had extra records in the list, so use these times only as a smoke check.

Cloud Run rejected a 128 MiB limit with always-allocated CPU. With request-based
CPU and both flags, 128 MiB failed startup. At 256 MiB the health check
occasionally succeeded but the UI encountered repeated HTTP 503s during login.
The failure cause was unconfirmed. Keep the default runtime for the full API.

## Optional dependency checks

After recording startup RSS, the driver checks the Bun module cache in each
child. It fails if an unused SDK has loaded, even when RSS stays under budget.
These checks use the default Mongo runner and local sockets without a Sentry DSN.

- Cloud Storage loads on the first bucket operation, Google Auth on Cloud Tasks
  dispatch or verification, and the Redis client on Redis rate limit store selection.
- The AI MCP client loads when connecting to a remote server. The server SDK loads
  when an incoming MCP request passes the configured auth checks.
- Sentry scope and logging calls use the core package. Configuring error tracking
  loads the Bun SDK. The example API enables passkeys, so only the worker and
  Todos process must skip the passkey SDK.
- Twilio, Secret Manager, PDF generation and seed scripts load on demand. The
  standalone worker also defers the demo AI harness until a script uses it.

Deferring a dependency moves some latency and memory use to the first operation
that needs it. Include that operation when sizing a production instance.

## Authenticated Todos

Construct [createTodosFunction](../../example-backend/src/todosFunction.ts) once
per instance with a trusted `authOrigin` and the same `mongoUri` as the API.
The returned Express app serves bearer-authenticated GET requests for `/todos`
and `/todos/:id`. Each read calls the existing API's `/auth/me` to validate the
session and resolve permissions, then loads the local user and applies the example's
owner checks. This adds an HTTP round trip and depends on the identity service.
Keep writes, actions, notifications and SyncDB on the standard API. The example
does not route production traffic to the function automatically.

## Retention tests

The driver signs up and signs in two users, checks ownership and refusal of
unauthenticated requests and writes, and verifies signed-out sessions lose access.
It measures heap after four equal batches with a pause and forced collection.
The final local run showed 38.3 to 39.1 MiB over 400 authenticated lists, 87.1
to 87.4 MiB over 400 session checks, and 88.1 to 88.5 MiB over 100 Socket.IO
connections using WebSocket transport. Small positive changes warrant trending.

The default run completes 100 jobs per mode. A separate `--soak` run before the
MCP optimization completed 1,000 jobs in each mode. Between jobs 250 and 1,000,
post-GC heap fell from 90.1 to 84.6 MiB in the API and 68.3 to 63.0 MiB in the
standalone worker. These sequential tests do not cover long-lived concurrent
sockets, production payloads or repeated failed jobs.

## Earlier import isolation experiments

Mean process RSS in MiB after the first successful response, before forced GC,
across three fresh processes on macOS arm64 with a separate MongoDB replica set.
The client ran in the measured process. These are local source runs using compiled
workspace packages. A deployment's peak memory can be higher.

| Workload | Bun 1.4.4 | Node 22.23.5 |
| --- | ---: | ---: |
| Host-owned example server, GET /health, initial baseline | 278.2 | — |
| Same server after deferring disabled Cloud Trace and changing OpenAPI retention | 288.5 | — |
| One anonymous list over an empty MongoDB collection, API root | 138.8 | 155.9 |
| Same list via `@terreno/api/modelRouter` | 68.5 | 87.0 |

The full server samples overlapped (250.6–299.7 versus 286.3–290.9 MiB).
Deferring tracing reduced the intermediate instrumentation sample from 167.8 to
147.6 MiB but showed no consistent ready-time saving. The two list rows isolate
the import change. The authenticated test above adds the application models and a remote session check.

## Reproduce the import experiments on Bun

Run from `example-backend` after workspace compilation. Use a disposable local
replica set. Full startup can run migrations and seed data. Export the example's
local auth secrets in the shell for the full server.

```sh
export MONGO_URI='mongodb://127.0.0.1:27017/terreno-profile?replicaSet=rs0'
bun --no-env-file src/scripts/profileMemory.ts
bun --no-env-file src/scripts/profileMemory.ts --function --root
bun --no-env-file src/scripts/profileMemory.ts --function 100
```

Repeat each command in fresh processes. Average the `rss` byte values from
`MEMORY` lines with phase `ready` and divide by 1,048,576. The optional count
adds batches of 100 sequential requests. Each batch ends with a 250 ms pause
and forced collection. Compare retained heap after warmup separately from RSS.

## Retention

The vendored OpenAPI schema map held discarded middleware strongly. A controlled
test kept 10,000 of 10,000 discarded handlers alive before the WeakMap change
and zero afterward. This affects repeated router construction. A fixed router
serving requests does not create a new handler per request.

In the narrow Bun list probe, post-GC heap went from 39.6 MiB at 1,000 requests
to 36.7 MiB at 10,000. The full server's health probe ended at 95.2 MiB of heap
after 1,000 requests. Neither run establishes behavior for authenticated traffic,
socket churn, jobs, or concurrent load.
