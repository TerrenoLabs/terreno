# Publish to npm with CircleCI trusted publishing

CircleCI publishes every `@terreno/*` package (and `create-terreno-app`) through
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers). Each publish asks
CircleCI for an OIDC token with the `npm:registry.npmjs.org` audience, and npm trades it
for a short-lived publish token. There is no long-lived `NPM_TOKEN` to rotate.

## How it works

- `scripts/ci/publish-package.sh` runs `circleci run oidc get --claims '{"aud": "npm:registry.npmjs.org"}'`
  and exports the result as `NPM_ID_TOKEN`, which npm reads on `npm publish`.
- `publish-release` and `publish-package-manual` run on the `node22_publish` executors
  (Node 22.14) and install npm 11 first: trusted publishing needs npm 11.5.1 or newer.
- If `NPM_TOKEN` is set in the `terreno-npm` context, the script still writes it to a
  per-publish npmrc. npm uses it only when the OIDC exchange fails, so a package without
  a trusted publisher keeps publishing during the switch.
- CircleCI publishes carry no provenance attestation: npm supports provenance only for
  GitHub Actions and GitLab.
- The GitHub Actions fallback (`publish-on-tag.yml`, `publish-syncdb-manual.yml`,
  `publish-feature-flags-manual.yml`) also publishes through trusted publishing: each
  publish job has `id-token: write`, installs npm 11, and runs in the `npm-publish`
  GitHub environment. Each job publishes through `scripts/ci/npm-publish.sh`: when
  `NPM_TOKEN` is unset it swaps setup-node's npmrc for an empty one, because an empty
  `_authToken` stops npm from trying OIDC.
  Those publishes do carry provenance.

## Why the context ID is required

CircleCI mints an OIDC token for every job in this project's pipelines, including
same-repo pull request jobs, and any job can ask for the `npm:registry.npmjs.org`
audience. npm accepts the token only when its claims match the trusted publisher, so the
publisher must be pinned to the `terreno-npm` context. A job only gets that context's ID
in its token when it runs with `context: terreno-npm`, and the context itself must be
restricted to release pipelines: Organization Settings → Contexts → `terreno-npm` → Add
Expression Restriction:

```
(pipeline.git.tag matches /[0-9]+\.[0-9]+\.[0-9]+.*/ or pipeline.git.branch.is_default == true)
  and not job.ssh.enabled
```

Without the context pin and this restriction, a branch that edits `.circleci/` could
publish. Release tags run `publish-release`, and the manual publish runs from `master`.
npm also rejects tokens from SSH reruns. Protect release tags with a GitHub tag ruleset,
since anyone who can push a matching tag could start a publish.

The GitHub Actions publisher needs the same kind of gate. Pin it to the `npm-publish`
environment, then in GitHub (Settings → Environments → `npm-publish`) add required
reviewers and limit deployment branches and tags to `master` and the release tags. A
branch that edits or dispatches a publish workflow then cannot publish without approval.

## Add the trusted publisher on npmjs.com (once per package)

Find the IDs in CircleCI first:

| Field | Where in CircleCI |
| --- | --- |
| Organization ID | Organization Settings → Overview |
| Project ID | Project Settings → Overview |
| Pipeline definition ID | Project Settings → Project Setup (the pipeline that runs `.circleci/config.yml`) |
| VCS origin | `github.com/TerrenoLabs/terreno` |
| Context IDs (required) | Organization Settings → Contexts → `terreno-npm` |

Then, for each published package, open npmjs.com → package → Settings → Trusted
Publishing → CircleCI, enter the fields above, and enable the `npm publish` action
(it is opt-in).

Add a second trusted publisher on the same package for the GitHub Actions fallback
(npm allows up to 10 per package): GitHub Actions, organization `TerrenoLabs`, repository
`terreno`, workflow filename `publish-on-tag.yml`, environment `npm-publish`. Add one more for
`publish-syncdb-manual.yml` on `@terreno/syncdb` and for
`publish-feature-flags-manual.yml` on `@terreno/feature-flags`, each with environment
`npm-publish` too. A publisher matched only by workflow filename can be bypassed by a
branch that drops the `environment:` line and dispatches the workflow. Values are case-sensitive and npm does not check them until a publish.
A new trusted publisher expires if it has no successful publish within 2 days.

Packages: `@terreno/api`, `test`, `blocks`, `ui`, `admin-backend`, `admin-frontend`,
`admin-spa`, `ai`, `api-health`, `announcements`, `comms`, `feature-flags`, `jobs`,
`mcp`, `syncdb`, `cli`, and `create-terreno-app`. The list matches the `packages=`
arrays in the `publish-release` job.

## Finish the switch

1. Publish a release (or a prerelease tag) and confirm every package lands.
2. Delete `NPM_TOKEN` from the `terreno-npm` CircleCI context and the `NPM_TOKEN`
   GitHub repository secret.
3. On each package, set Settings → Publishing access to
   "Require two-factor authentication and disallow tokens". Both CircleCI and the
   GitHub Actions fallback keep publishing, through their trusted publishers.

## Troubleshooting

- `ENEEDAUTH` or `404` on publish: the org, project, or pipeline definition ID on
  npmjs.com does not match this pipeline, or the `npm publish` action is not enabled.
- npm rejects OIDC tokens from SSH reruns (`ssh_rerun: true`). Rerun without SSH.
