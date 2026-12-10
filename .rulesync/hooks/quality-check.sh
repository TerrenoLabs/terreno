#!/usr/bin/env bash
# Runs before an agent's shell command. Only opening a PR (`gh pr create`, `brewery forge pr create`) is gated: the branch has to pass
# `bun run prepush` (the checks CI would run for the changed files) before a PR is opened.
# Every other command passes straight through. Exit 2 blocks the command.

set -uo pipefail

hook_input="$(cat)"
pr_create_pattern='\\?"(command|CommandLine)\\?"[[:space:]]*:[[:space:]]*\\?"(([^"\\]|\\.)*(;|&|\||\(|\\n))?[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]"\\]*[[:space:]]+)*(gh|(brewery[[:space:]]+)?forge)[[:space:]]+pr[[:space:]]+create'
if ! grep -Eq "$pr_create_pattern" <<<"$hook_input"; then
  exit 0
fi

repository_root="$(git rev-parse --show-toplevel)"
cd "$repository_root"

if ! command -v bun >/dev/null 2>&1 && [[ -x "${HOME}/.bun/bin/bun" ]]; then
  export PATH="${HOME}/.bun/bin:${PATH}"
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "PR blocked: bun not found on PATH (install: https://bun.sh)" >&2
  exit 2
fi

list_workspace_dirs() {
  local repo_root="$1"
  sed -n '/"workspaces"[[:space:]]*:/,/]/p' "${repo_root}/package.json" \
    | sed -n 's/^[[:space:]]\{4,\}"\([^"]*\)".*/\1/p'
}

package_name() {
  local manifest="$1"
  sed -n 's/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -1
}

# Ready when TypeScript and every workspace package are linked under node_modules.
workspace_deps_ready() {
  local repo_root="$1"
  local deps_root="$2"
  local rel=""
  local name=""
  if [[ ! -f "${deps_root}/node_modules/typescript/package.json" ]]; then
    return 1
  fi
  while IFS= read -r rel; do
    if [[ -z "$rel" || ! -f "${repo_root}/${rel}/package.json" ]]; then
      continue
    fi
    name="$(package_name "${repo_root}/${rel}/package.json")"
    if [[ -z "$name" ]]; then
      continue
    fi
    if [[ ! -f "${deps_root}/node_modules/${name}/package.json" ]]; then
      return 1
    fi
  done < <(list_workspace_dirs "$repo_root")
  return 0
}

# Cloud agents may reach this before workspace install finishes. Typecheck needs linked
# workspace packages, not only node_modules/typescript.
deps_root="${QUALITY_CHECK_DEPS_ROOT:-$repository_root}"
if ! workspace_deps_ready "$repository_root" "$deps_root"; then
  echo "Quality checks: installing workspace dependencies..." >&2
  bun install --frozen-lockfile >&2 || {
    echo "PR blocked: bun install --frozen-lockfile failed" >&2
    exit 2
  }
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
if bun run prepush >"$log" 2>&1; then
  exit 0
fi

tail -n 150 "$log" >&2
echo "PR blocked: bun run prepush failed. Fix every failing step, then create the PR again." >&2
exit 2
