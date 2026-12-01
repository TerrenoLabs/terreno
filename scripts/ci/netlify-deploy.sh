#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <demo|frontend|docs> <production|preview> [alias]" >&2
  echo "Set NETLIFY_DRY_RUN=1 to build and print the deploy without credentials or publishing." >&2
  echo "Set NETLIFY_PREBUILT_DIR=<abs dir> to publish an already built directory without building." >&2
  exit 2
fi

target="$1"
mode="$2"
alias_name="${3:-}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

case "$target" in
  demo)
    site_id="${NETLIFY_DEMO_SITE_ID:-}"
    site_name="terreno-demo"
    netlify_filter="terreno-demo"
    deployment_env="demo"
    ;;
  frontend)
    site_id="${NETLIFY_FRONTEND_EXAMPLE_SITE_ID:-}"
    site_name="terreno-frontend"
    netlify_filter="@terreno/example-frontend"
    deployment_env="example-frontend"
    ;;
  docs)
    site_id="${NETLIFY_DOCS_SITE_ID:-}"
    site_name="terreno-docs"
    netlify_filter="@terreno/website"
    deployment_env="docs"
    ;;
  *)
    echo "Unknown Netlify target: $target" >&2
    exit 2
    ;;
esac

if [ "$mode" = "preview" ] && [ -z "$alias_name" ]; then
  echo "Preview deploy requires an alias" >&2
  exit 2
fi
if [ "$mode" != "production" ] && [ "$mode" != "preview" ]; then
  echo "Unknown Netlify deploy mode: $mode" >&2
  exit 2
fi

dry_run="${NETLIFY_DRY_RUN:-}"
export NETLIFY_SITE_ID="$site_id"
if [ -z "$dry_run" ] && { [ -z "${NETLIFY_AUTH_TOKEN:-}" ] || [ -z "${NETLIFY_SITE_ID:-}" ]; }; then
  echo "Cannot run Netlify ${target} ${mode} deploy: terreno-netlify is missing NETLIFY_AUTH_TOKEN or the site id." >&2
  exit 1
fi

prebuilt_dir="${NETLIFY_PREBUILT_DIR:-}"
if [ -n "$prebuilt_dir" ] && [ ! -d "$prebuilt_dir" ]; then
  echo "NETLIFY_PREBUILT_DIR is not a directory: $prebuilt_dir" >&2
  exit 2
fi

# Moving master to a new major freezes the previous production major onto alias v<major> first,
# so this deploy's versions.json lists it. A failed freeze stops the deploy: production must not
# replace the old major before its alias exists. See docs/how-to/demo-versions.md.
if [ "$target" = "demo" ] && [ "$mode" = "production" ] && [ -z "$prebuilt_dir" ]; then
  # A dry run only plans the freeze: it must never check out or build an old commit.
  freeze_plan_only="${DEMO_FREEZE_PLAN_ONLY:-$dry_run}"
  freeze_args=(scripts/demo/publishDemoVersions.ts freeze)
  if [ -n "$freeze_plan_only" ]; then
    freeze_args+=(--plan-only)
  fi
  frozen_alias="$(bun "${freeze_args[@]}")"
  if [ -n "$frozen_alias" ] && [ -n "$freeze_plan_only" ]; then
    # Nothing was deployed to the alias, so versions.json must not list it.
    echo "Plan only: would freeze ${frozen_alias} and list it in versions.json" >&2
  elif [ -n "$frozen_alias" ]; then
    DEMO_VERSION_ALIASES="${DEMO_VERSION_ALIASES:+${DEMO_VERSION_ALIASES},}${frozen_alias}"
  fi
fi

if [ -n "$prebuilt_dir" ]; then
  # The demo backfill builds an old commit in its own worktree and only deploys through here.
  publish_dir="$prebuilt_dir"
else
case "$target" in
  demo)
    bun run --filter '@terreno/blocks' --filter '@terreno/ui' compile
    bun run --filter '@terreno/ui' types
    (cd demo && bun run export)
    bash demo/scripts/fix-netlify-assets.sh demo/dist
    # Fixture messages are real files via generateStaticParams. Any other id, such as a
    # removed message, still has to load the client so it can show the missing-message screen.
    printf '/*    /index.html   200\n' > demo/dist/_redirects
    if [ "$mode" = "production" ]; then
      # Every demo major reads versions.json from production for its version dropdown, so it
      # must be cross-origin readable from the v<major> aliases. It is public and credential-free.
      manifest_args=(scripts/demo/publishDemoVersions.ts --out demo/dist/versions.json --probe --discover-branches)
      if [ -n "${DEMO_VERSION_ALIASES:-}" ]; then
        manifest_args+=(--aliases "$DEMO_VERSION_ALIASES")
      fi
      bun "${manifest_args[@]}"
      printf '/versions.json\n  Access-Control-Allow-Origin: *\n  Cache-Control: public, max-age=300\n' \
        > demo/dist/_headers
    fi
    publish_dir="demo/dist"
    ;;
  frontend)
    node .github/scripts/compile-workspace-deps.js example-frontend admin-frontend api ai
    bun run --filter '@terreno/admin-frontend' --filter '@terreno/api' --filter '@terreno/ai' compile
    # STABLE_BACKEND_URL moves the stable web app with the backend (see backend-auth-env.sh).
    prod_url="${STABLE_BACKEND_URL:-https://terreno-backend-example-7knxlrnpqq-uc.a.run.app}"
    api_url="${EXPO_PUBLIC_API_URL:-$prod_url}"
    jq --arg url "$api_url" \
      '.expo.extra.BASE_URL = $url | .expo.extra.apiBaseUrl = $url' \
      example-frontend/app.json > example-frontend/app.json.tmp
    mv example-frontend/app.json.tmp example-frontend/app.json
    # Netlify and Cloud Run are different sites, so Better Auth's session cookie would be a
    # third-party cookie that Safari blocks. The web build signs in with a stored bearer token.
    export EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER=true
    (cd example-frontend && bun run export)
    bash demo/scripts/fix-netlify-assets.sh example-frontend/dist
    printf '/*    /index.html   200\n' > example-frontend/dist/_redirects
    publish_dir="example-frontend/dist"
    ;;
  docs)
    bun run --filter '@terreno/blocks' --filter '@terreno/ui' compile
    bun run --filter '@terreno/ui' types
    (cd website && bun run generate:components && bun run generate:api)
    (
      cd website
      # Docusaurus sizes its SSG worker pool from the CPU count, which can report the
      # host's cores inside CI containers. Each worker loads the full server bundle.
      DOCUSAURUS_SSG_WORKER_THREAD_COUNT=1 \
        DOCS_PREVIEW="$([ "$mode" = "preview" ] && echo true || echo false)" \
        DEMO_URL=https://terreno-demo.netlify.app \
        bunx docusaurus build --no-minify
    )
    # Released versions are prebuilt once at release time; unpack them, don't rebuild.
    if [ "$mode" = "production" ]; then
      scripts/ci/docs-archive.sh fetch website/build
    fi
    publish_dir="website/build"
    ;;
esac
fi

# gcp-cd-preview runs in a separate workflow; publish only once its backend answers.
if [ -z "$dry_run" ] && [ -n "${NETLIFY_WAIT_FOR_HEALTH_URL:-}" ]; then
  scripts/ci/wait-cloud-run-health.sh "$NETLIFY_WAIT_FOR_HEALTH_URL" 1200
fi

# netlify-cli sees the Bun workspace as a monorepo and refuses to guess a package in CI.
# Absolute --dir keeps the publish path independent of the filtered package's base dir.
# --no-build: this script already built publish_dir. Without it netlify-cli runs the root
# netlify.toml docs build (wipe node_modules, reinstall, full Docusaurus) on every deploy.
publish_path="$publish_dir"
if [[ "$publish_path" != /* ]]; then
  publish_path="$repo_root/$publish_dir"
fi
args=(deploy --no-build --filter "$netlify_filter" --dir "$publish_path" --site "$NETLIFY_SITE_ID" --auth "${NETLIFY_AUTH_TOKEN:-}")
if [ "$mode" = "production" ]; then
  args+=(--prod)
  deployment_url="https://${site_name}.netlify.app"
  deployment_description="${target} production deploy"
else
  args+=(--alias "$alias_name")
  # Aliases are pr-N (docs: docs-pr-N); GitHub environments are <env>-preview-pr-N.
  # A preview/<major> branch deploys alias v<major> and gets environment <env>-v<major>.
  if [[ "$alias_name" == *pr-* ]]; then
    deployment_env="${deployment_env}-preview-pr-${alias_name##*pr-}"
  else
    deployment_env="${deployment_env}-${alias_name}"
  fi
  deployment_url="https://${alias_name}--${site_name}.netlify.app"
  deployment_description="${target} preview ${alias_name}"
fi

if [ -n "$dry_run" ]; then
  # Never echo the token; a dry run shows what would publish, from which directory, to where.
  printf 'Dry run: netlify-cli@latest'
  for arg in "${args[@]}"; do
    if [ "$arg" = "${NETLIFY_AUTH_TOKEN:-}" ] && [ -n "$arg" ]; then
      arg="<redacted>"
    fi
    printf ' %s' "$arg"
  done
  printf '\nDry run: would publish %s to %s\n' "$publish_dir" "$deployment_url"
  exit 0
fi

# shellcheck source=scripts/ci/github-deployment-lib.sh
source scripts/ci/github-deployment-lib.sh
with_github_deployment "$deployment_env" "$deployment_description" "$deployment_url" \
  bunx --bun netlify-cli@latest "${args[@]}"
