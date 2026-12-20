---
name: docs-audit
description: >-
  Detect documentation drift — undocumented components, missing TypeDoc props,
  and stale generated pages. Runnable locally or via the weekly CircleCI docs
  sweep.
---
# Docs Audit

Find gaps between code and documentation before they reach users.

## When to run

- On demand before a release
- After large UI or API refactors
- When the weekly docs sweep PR lists audit errors it could not fix

## Workflow

1. **Prepare TypeDoc input**

   ```bash
   cd ui && bun run compile && bun run types
   ```

2. **Run the audit script**

   ```bash
   bun run website/scripts/docs-audit.ts
   ```

3. **Review output**
   - Missing generated component pages → run `bun run website:generate`
   - Components without TypeDoc props → add JSDoc on props in `ui/src/Common.ts` (or the component's props interface)
   - Broken internal links → `bun run website:build` (Docusaurus fails on broken links)
   - Missing published-package README or `docs/reference/<pkg>.md` → add the standard README template and reference page
   - Internal leakage (`flourish-terreno`, `.cursor/rules`, Linear `PRO-`/`FH-` IDs, Cloud Run `a.run.app`) → remove or replace with a consumer-facing placeholder

4. **Optional deeper checks**
   - Diff `ui/src/index.tsx` exports against `docs/reference/ui.md`
   - Diff `api/src/index.ts` exports against `docs/reference/api.md`
   - Search docs for removed symbol names

5. **Fix and re-run** until the audit passes. README and leakage failures are **errors** (CI fails). Missing TypeDoc props on stories are warnings.

## CI

The CircleCI `docs-sweep` job (`scripts/docs-agent/sweep.ts`) runs this audit and
`bun run check:docs-code` weekly on master, has an agent fix the drift, and opens or updates
one PR from the `docs-sweep` branch. Every PR that changes package source also gets an
advisory `docs-check` comment naming pages it may leave stale. See
`docs/how-to/circleci.md` (Docs agents).

## Integration

- `release` skill: run docs audit before cutting a release if the changelog includes API surface changes.
- `update-docs` skill: use audit output as the fix list after regenerating docs.
  Architecture docs that contradict code are the same class of drift as missing pages.
