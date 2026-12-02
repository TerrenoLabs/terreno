# @terreno/cli

The `terreno` command line for Terreno apps. It searches the docs, generates code, scaffolds
apps, calls any OpenAPI operation as a REST client, and drives a running dev stack (logs,
Mongo reads, SyncDB state, the web and native app).

Every MCP tool from `@terreno/mcp` has a `terreno` command that calls the same handler, so an
agent with a shell can use all of them with no MCP configuration.

## Install

```bash
bun add -d @terreno/cli
```

Or run it without installing:

```bash
bunx @terreno/cli --help
```

The CLI needs Bun 1.4.4 or later.

## Quick start

Print every command:

```bash
terreno --help
```

```text
Usage: terreno <command> [options]

The Terreno CLI wraps docs search, generators, bootstrap, local project tools,
and OpenAPI REST calls for Terreno apps. Every MCP tool is reachable here, so an
agent with a shell needs no MCP configuration.
...
```

Generate a Mongoose model that follows Terreno conventions:

```bash
terreno generate model --name Todo --field title:String:required --owner
```

```text
import mongoose from "mongoose";
import { addDefaultPlugins } from "@terreno/api";

interface TodoDocument extends mongoose.Document {
  title: string;
  ownerId: mongoose.Types.ObjectId;
...
```

List every MCP tool the CLI can call:

```bash
terreno tool list
```

```text
application_info    local   Read the consumer app's package.json workspaces and key dependency versions ...
database_schema     local   List Mongo collections with indexes and counts ...
database_query      local   Read-only Mongo: find, aggregate (no $out/$merge/$function), countDocuments, distinct.
...
```

Print the local `@terreno/*` versions of the app you are in:

```bash
terreno info
```

```text
# Application info

- **projectRoot**: `/path/to/your-app`
- **bun.lock present**: yes
...
```

## What's included

- **Docs:** `terreno docs search`, `docs component`, `docs upgrade`, `docs notes`.
- **Generators:** `terreno generate syncdb | sdk | rest-cli | model | route | screen | form | admin`.
- **Bootstrap:** `terreno bootstrap app | mcp | rules` writes a full-stack app, a backend-only
  MCP server, or AI editor rules.
- **REST client:** `terreno api list | call | request` plus `terreno login` / `logout` for any
  OpenAPI spec.
- **Dev stack tools:** `terreno logs`, `state`, `db schema | query`, `syncdb action | snapshot`,
  `web`, `browser`, `navigate`, `eval`, `storage`, `dev`, `dispatch`.
- **Any MCP tool by name:** `terreno tool list | schema | call`.

State-changing tools (`terreno dispatch`, `storage write`, `dev run`, `syncdb action`, `eval`)
need `TERRENO_MCP_EVAL=1` on the process that runs them.

## Documentation

Full command reference: [CLI reference](https://terreno-docs.netlify.app/reference/cli/)

## License

Licensed under the [MIT License](https://github.com/TerrenoLabs/terreno/blob/master/LICENSE).

## Contributing

See [CONTRIBUTING.md](https://github.com/TerrenoLabs/terreno/blob/master/CONTRIBUTING.md) for
contribution guidelines.
