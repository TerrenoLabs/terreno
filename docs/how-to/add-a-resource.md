# How to add a resource

One command adds a synced, admin-visible resource: model, types, route, registration, and a
backend test. Run it from the app root (with `backend/` and `frontend/`).

## 1. Preview the plan

```bash
terreno generate resource Note --field title:String:required --field body:String --dry-run
```

Nothing is written. Add `--json` for `{ok, applied, plan, sdk}`.

## 2. Apply it

```bash
terreno generate resource Note --field title:String:required --field body:String
```

Existing files are not overwritten unless you pass `--force`. Use `--skip <part>` to leave a
part out, and `--backend <dir>` / `--frontend <dir>` for non-default folders.

## 3. SDK regeneration

If the backend answers at `http://localhost:$PORT/openapi.json` (default port 4000), the
command runs `bun run sdk` and `bun run sync-sdk` in the frontend. Otherwise it tells you to
run them once the backend is up. Pass `--skip sdk` to never run them.

## 4. Start the app

```bash
bun run dev
```

## See also

- [Create a synced model](./create-a-model.md) for the manual steps
- [CLI reference](../reference/cli.md)
