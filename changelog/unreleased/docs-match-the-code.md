---
category: Fixed
---

- Agent rules, package READMEs, the docs, installable skills, package `.ai` guidelines, and the MCP bootstrap templates no longer teach removed APIs (`setupServer`, `modelRouterOptions`, `findOneOrThrow`, `modelInterfaces`, `@terreno/rtk` as a current package) or import names that no `@terreno/*` package exports. The security policy now states one support rule with no version numbers.
- New `bun run check:docs-code` fails when a fenced `ts` / `tsx` block in those files imports a missing `@terreno/*` export or a file names a removed API outside an allowlisted history page. New `bun run check:package-lists` (regenerate with `bun run packages:sync`) keeps the package lists in the README and agent rules equal to the workspace manifests. CircleCI runs both in the `docs-code-check` job.
- `linkSocialWithHandoff` is now exported from `@terreno/syncdb/auth`, as the docs already said.
- The docs site publishes `llms.txt` and `llms-full.txt` for coding agents.
- New "Build a todo app" tutorial, and the create-a-model how-to now covers local-first sync.
- The MCP model validator and server template recommend `findExactlyOne` / `findOneOrNone` instead of the nonexistent `findOneOrThrow`.
