# Terreno Template App

A full-stack application built with the Terreno framework.

## Project Structure

- **frontend/** - Expo/React Native frontend
- **backend/** - Express/Mongoose backend

## Development

```bash
# Install dependencies
cd backend && bun install
cd frontend && bun install

# Start backend (port 4000)
cd backend && bun run dev

# Start frontend (port 8082)
cd frontend && bun run web

# Regenerate frontend/store/apiSdk.ts after backend changes (backend running)
cd frontend && bun run sdk
```

## Adding Features

1. Create model in `backend/src/models/`
2. Create route in `backend/src/api/`
3. Register route in `backend/src/server.ts`
4. Regenerate API hooks: `cd frontend && bun run sdk` (writes `store/apiSdk.ts`)
5. Create screens in `frontend/app/`

## Code Style

- Use TypeScript with ES modules
- Use Luxon for dates
- Prefer const arrow functions
- Named exports preferred
- Use interfaces over types
