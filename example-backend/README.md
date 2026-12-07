# Backend

Backend API built with @terreno/api, Bun, and MongoDB. Deployed to Google Cloud Run on push to master.

## Setup

1. Install dependencies:
```bash
bun install
```

2. Copy `.env.example` to `.env` and configure required variables:
```bash
cp .env.example .env
```

   **Required variables** (must be set):
   - `MONGO_URI` - MongoDB connection string (replica set required for realtime; default: `mongodb://127.0.0.1:27017/terreno-example?replicaSet=rs0`)
   - `BETTER_AUTH_SECRET` - Better Auth session encryption secret (min 32 chars)
   - `BETTER_AUTH_URL` - Better Auth base URL (default: `http://localhost:4000`)
   - `TOKEN_SECRET` - Legacy JWT secret (still used by RealtimeApp socket fallback)
   - `TOKEN_ISSUER` - JWT issuer claim
   - `REFRESH_TOKEN_SECRET` - Refresh token secret
   - `SESSION_SECRET` - Express session secret

   The example app defaults to `AUTH_PROVIDER=better-auth`. Set `AUTH_PROVIDER=jwt` to use legacy Passport/JWT auth instead.

   See `.env.example` for all available configuration options.

3. Start MongoDB as a single-node replica set (change streams need one). `terreno dev` does this for you. To do it by hand:
```bash
mkdir -p .devdata/mongo
mongod --replSet rs0 --port 27017 --bind_ip 127.0.0.1 --dbpath .devdata/mongo
# once, in another terminal:
mongosh --eval 'rs.initiate({_id: "rs0", members: [{_id: 0, host: "127.0.0.1:27017"}]})'
```
Then run `bun run dev`. A plain `docker run mongo` is a standalone server and will not work.

### Environment Variables

Bun automatically loads `.env` files before your code runs — no `dotenv` package needed. Just place a `.env` file in the project root and access variables via `process.env`. Bun loads these files in order of priority:

1. `.env.local` (highest priority)
2. `.env.development` / `.env.production` (based on `NODE_ENV`)
3. `.env` (lowest priority)

See [Bun .env docs](https://bun.sh/docs/runtime/env) for details.

## Development

Start the development server with hot reload:
```bash
bun run dev
```

## Admin (`AdminApp`)

`src/server.ts` registers `@terreno/admin-backend` with a **full admin UI v2** surface for the example app: home dashboard slots (stats, feature-flag shortcut, scripts, version config, recent audit), per-model filters, fieldsets, list display and row links, read-only fields, bulk row actions, `AuditApp` / `AuditEvent` (no `AdminAuditLog`), maintenance scripts, and a `customScreens` entry for the SyncDB Load Lab under Developer tools. The frontend-only “Admin feature map” is registered in `example-frontend` through `AdminProvider.screens`, not here. Pair with `example-frontend` Profile → Admin to explore the UI (model cards and tools render on the list screen below the home widgets).

MCP service tokens are on. `TerrenoApp` sets `mcpServiceTokens: {enabled: true, publicMcpUrl: PUBLIC_API_URL or BETTER_AUTH_URL}`. Operators mint keys from `POST /mcp/service-tokens`. Admins list and revoke every user's tokens at **Admin → MCP service tokens** (`/admin/mcp-service-tokens`). Admin delete sets `revokedAt`; it does not hard-delete the row. See [Connect an MCP client with a service token](../docs/how-to/connect-mcp-service-token.md).

## Scripts

- `bun run dev` - Start development server with hot reload
- `bun run start` - Start production server
- `bun run build` - Build for production
- `bun test` - Run tests
- `bun test --watch` - Run tests in watch mode
- `bun test --coverage` - Run tests with coverage report
- `bun run lint` - Check code with Biome
- `bun run lint:fix` - Fix linting issues
- `bun run format` - Format code with Biome

## Project Structure

```
src/
├── api/           # API route handlers
├── models/        # Mongoose models
├── scripts/       # Utility scripts
├── services/      # Business logic services
├── tasks/         # Background tasks
├── test/          # Test setup and helpers
├── types/         # TypeScript type definitions
└── utils/         # Utility functions
```

## Testing

Tests are written using Bun's built-in test runner with expect assertions.

- Test files: `*.test.ts` (placed next to the code they test)
- Test setup: `src/test/setup.ts` (automatically loaded)
- Test helpers: `src/test/helpers.ts`

See [src/test/README.md](src/test/README.md) for detailed testing documentation.

**Running tests:**
```bash
bun test              # Run all tests
bun test --watch      # Watch mode
bun test --coverage   # With coverage report
```

