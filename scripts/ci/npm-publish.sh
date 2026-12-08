#!/usr/bin/env bash
# npm publish for the GitHub Actions publish workflows. Run from the package directory;
# arguments go to npm publish. Publishes through npm trusted publishing (OIDC) and falls
# back to NODE_AUTH_TOKEN only when it is set.
set -euo pipefail

# setup-node writes `_authToken=${NODE_AUTH_TOKEN}` into its npmrc. An empty token still
# counts as configured auth, which stops npm from trying OIDC, so use an empty npmrc.
if [ -z "${NODE_AUTH_TOKEN:-}" ]; then
  export NPM_CONFIG_USERCONFIG="${RUNNER_TEMP:-$(mktemp -d)}/oidc.npmrc"
  : > "$NPM_CONFIG_USERCONFIG"
fi

npm publish "$@"
