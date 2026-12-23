# Scripts

Utility scripts for development, migration, or one-off tasks go here.

Scripts can be run with:
```bash
bun run src/scripts/yourScript.ts
```

## Release announcement packs

[`announcement-pack.ts`](./announcement-pack.ts) turns a pack directory such as
`announcements/releases/1.14.0/` into the `POST /announcements/import-release` body.

```bash
bun run announcements:pack announcements/releases/1.14.0                  # print JSON
bun run announcements:pack announcements/releases/1.14.0 --upload http://localhost:4000
```

Add `--publish` to import live instead of as drafts. See
[Announcement release packs](../../../docs/reference/announcement-release-packs.md).

## Graphics

[`generateGraphic.ts`](./generateGraphic.ts) draws a graphic with Nano Banana 2.1 and
improves it with critiques from Gemini 4 Neon. It needs `GEMINI_API_KEY`.

```bash
bun run graphic --brief "Square app icon: a teal mountain on cream" --rounds 2
bun run graphic --brief "<same brief>" --from .graphics/<dir>/round-2.png --feedback "Sharper peak"
```

See [Generate and iterate on a graphic](../../../docs/how-to/generate-graphics.md).

## Admin scripts as a CLI

Every script registered on the admin panel (see [`../adminScripts.ts`](../adminScripts.ts))
is also runnable from the command line via [`runAdminScript.ts`](./runAdminScript.ts).
This lets you (and AI assistants) run the exact same scripts that the admin UI
exposes, without going through HTTP.

```bash
# List all available admin scripts
bun run script --list

# Show a script's arguments
bun run script countRecords --help

# Dry run by default (no changes applied)
bun run script countRecords --model todos

# Apply changes with --wet
bun run script seedFeatureFlags --wet

# Load the synthetic chat-safety dataset into the database this process uses
bun run script seedChatSafetyDataset --wet

# Fill AI Observability with demo prompts, experiments, traces, review items, and a judged review batch
bun run script seedAiObservabilityDemo --wet

# Machine-readable output for tooling
bun run script countRecords --json --model users
```

### Arguments

Scripts read arguments through `ctx.args` in a flexible way. The CLI accepts:

- `--name=value` or `--name value`
- `--flag` (boolean true) and `--no-flag` (boolean false)
- short aliases `-x`
- repeated flags (collected into an array)
- positional arguments (via `ctx.args.positional`)

Declare the args a script expects with the `args` field on its
`AdminScriptConfig` to get type coercion, defaults, validation, and help text.
The same arguments can be passed over HTTP (query params or a JSON body) when
running a script from the admin UI, so a script reads them identically no matter
how it was invoked. Reserved CLI flags (`--wet`, `--wetRun`, `--dry`, `--json`,
`--list`, `--help`/`-h`) control the runner and are not passed to the script.

## Example

```typescript
import { connectToMongoDB } from "../utils/database";
import { logger } from "@terreno/api";

const runScript = async (): Promise<void> => {
  await connectToMongoDB();
  
  logger.info("Running script");
  // Script logic here
  
  process.exit(0);
};

runScript();
```

