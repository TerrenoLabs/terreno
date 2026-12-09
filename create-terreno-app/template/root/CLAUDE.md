# Terreno Template App

A full-stack application built with the Terreno framework.

## Project Structure

- **frontend/** - Expo/React Native frontend
- **backend/** - Express/Mongoose backend

## Development

```bash
# Start MongoDB, seed, the API (port 4000) and the web app (port 8082)
bun run dev

# Regenerate frontend/store/apiSdk.ts and syncDbSdk.ts after backend changes (backend running)
bun run sdk
```

`bun install` runs in the app root, `backend/` and `frontend/` (each has its own lockfile).

## Adding Features

1. Create the model in `backend/src/models/` with `syncPlugin` and `isDeletedPlugin` for a synced collection
2. Create the route in `backend/src/api/` with `modelRouter("/path", Model, {sync: {...}, permissions})`
3. Register the route in `backend/src/server.ts`
4. Regenerate the hooks: `bun run sdk` (a synced collection also goes in the `--collections` list of the `sync-sdk` script in `frontend/package.json`)
5. Create screens in `frontend/app/` that read and write with `useQuery` / `useMutate` from `@terreno/syncdb/react`

## Generate a Resource

`terreno generate resource` scaffolds the model, types, route, test, and screens for one resource, registers it, and regenerates the SDK:

```bash
bunx terreno generate resource Note --field title:String:required
```

Add `--field name:Type[:required]` once per field. Run it from the app root, then review the diff.

## Code Style

- Use TypeScript with ES modules
- Use Luxon for dates
- Prefer const arrow functions
- Named exports preferred
- Use interfaces over types
