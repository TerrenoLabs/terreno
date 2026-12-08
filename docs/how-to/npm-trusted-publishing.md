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

## Add the trusted publisher on npmjs.com (once per package)

Find the IDs in CircleCI first:

| Field | Where in CircleCI |
| --- | --- |
| Organization ID | Organization Settings → Overview |
| Project ID | Project Settings → Overview |
| Pipeline definition ID | Project Settings → Project Setup (the pipeline that runs `.circleci/config.yml`) |
| VCS origin | `github.com/TerrenoLabs/terreno` |
| Context IDs (optional) | Organization Settings → Contexts → `terreno-npm` |

Then, for each published package, open npmjs.com → package → Settings → Trusted
Publishing → CircleCI, enter the fields above, and enable the `npm publish` action
(it is opt-in). Values are case-sensitive and npm does not check them until a publish.
A new trusted publisher expires if it has no successful publish within 2 days.

Packages: `@terreno/api`, `test`, `blocks`, `ui`, `admin-backend`, `admin-frontend`,
`admin-spa`, `ai`, `api-health`, `announcements`, `comms`, `feature-flags`, `jobs`,
`mcp`, `syncdb`, `cli`, and `create-terreno-app`. The list matches the `packages=`
arrays in the `publish-release` job.

## Finish the switch

1. Publish a release (or a prerelease tag) and confirm every package lands.
2. Delete `NPM_TOKEN` from the `terreno-npm` CircleCI context.
3. On each package, set Settings → Publishing access to
   "Require two-factor authentication and disallow tokens".

The GitHub Actions fallback in `.github/workflows/publish-on-tag.yml` still uses the
repository `NPM_TOKEN` secret; it stops working once tokens are disallowed.

## Troubleshooting

- `ENEEDAUTH` or `404` on publish: the org, project, or pipeline definition ID on
  npmjs.com does not match this pipeline, or the `npm publish` action is not enabled.
- npm rejects OIDC tokens from SSH reruns (`ssh_rerun: true`). Rerun without SSH.
