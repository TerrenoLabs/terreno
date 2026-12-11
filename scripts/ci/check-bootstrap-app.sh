#!/usr/bin/env bash
# Proves a generated app reaches a synced todo with `bun run dev` and nothing else installed.
#
#   [BOOTSTRAP_SOURCE=checkout|npm] [BOOTSTRAP_VERSION=<tag>] bash scripts/ci/check-bootstrap-app.sh
#
# checkout (default): generates with `terreno bootstrap app --terreno-path` from this checkout.
#   Expects `bun install` to have run.
# npm: generates with `bunx create-terreno-app@<BOOTSTRAP_VERSION>` and installs from the
#   registry, the path a real user takes. BOOTSTRAP_VERSION is required.
#
# Full variant: boots the app with no MongoDB provided, probes health, web, login and a todo
# round trip, runs the backend tests and the Playwright todos and notes specs, then asserts a clean
# SIGINT shutdown. Minimal variant: generates with --minimal, type-checks, runs backend tests.
set -euo pipefail

BOOTSTRAP_SOURCE="${BOOTSTRAP_SOURCE:-checkout}"
BOOTSTRAP_VERSION="${BOOTSTRAP_VERSION:-}"
BOOT_TIMEOUT_SECONDS=180
SHUTDOWN_TIMEOUT_SECONDS=15
# CI keeps 27017; a sandbox where that port is taken sets MONGO_PORT; the script points the dev job's MONGO_URI at it.
MONGO_PORT="${MONGO_PORT:-27017}"
APP_PORTS=(4000 8082 "$MONGO_PORT")

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work_dir="$(mktemp -d)"
dev_log="$work_dir/dev.log"
dev_pid=""
current_step="start"

step() {
  current_step="$1"
  echo "==> $1"
}

port_is_open() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2> /dev/null
}

cleanup() {
  local status=$?
  if [ -n "$dev_pid" ] && kill -0 "$dev_pid" 2> /dev/null; then
    kill -INT -- "-$dev_pid" 2> /dev/null || kill -INT "$dev_pid" 2> /dev/null || true
    sleep 2
    kill -KILL -- "-$dev_pid" 2> /dev/null || true
  fi
  if [ "$status" -ne 0 ]; then
    echo "Bootstrap check failed at step: $current_step" >&2
    if [ -f "$dev_log" ]; then
      echo "Last 50 lines of terreno dev output:" >&2
      tail -n 50 "$dev_log" >&2 || true
    fi
    # Keep Playwright traces and screenshots for the workflow's failure artifact.
    if [ -n "${BOOTSTRAP_ARTIFACTS_DIR:-}" ] && [ -d "$work_dir/app/frontend/test-results" ]; then
      mkdir -p "$BOOTSTRAP_ARTIFACTS_DIR"
      cp -R "$work_dir/app/frontend/test-results" "$BOOTSTRAP_ARTIFACTS_DIR/" || true
    fi
  fi
  rm -rf "$work_dir"
  exit "$status"
}
trap cleanup EXIT

# Fail fast before the slow compile when something else already holds a port the app needs.
step "check ports are free"
for port in "${APP_PORTS[@]}"; do
  if port_is_open "$port"; then
    echo "Port $port is in use. Stop the process that holds it and run the check again." >&2
    exit 1
  fi
done

if [ "$BOOTSTRAP_SOURCE" != "checkout" ] && [ "$BOOTSTRAP_SOURCE" != "npm" ]; then
  echo "BOOTSTRAP_SOURCE must be checkout or npm, got: $BOOTSTRAP_SOURCE" >&2
  exit 1
fi
if [ "$BOOTSTRAP_SOURCE" = "npm" ] && [ -z "$BOOTSTRAP_VERSION" ]; then
  echo "BOOTSTRAP_SOURCE=npm needs BOOTSTRAP_VERSION=<tag>." >&2
  exit 1
fi

# Packs keep the same file name between runs, so a shared install cache can serve stale contents.
export BUN_INSTALL_CACHE_DIR="$work_dir/bun-cache"

# Generates an app into $1; the remaining arguments pass through to the generator.
generate_app() {
  local app_dir="$1"
  shift
  if [ "$BOOTSTRAP_SOURCE" = "npm" ]; then
    (cd "$(dirname "$app_dir")" && bunx "create-terreno-app@$BOOTSTRAP_VERSION" \
      "$(basename "$app_dir")" --yes "$@")
    return
  fi
  bun cli/dist/bin.js bootstrap app --name bootstrap-check --display-name "Bootstrap Check" \
    --dir "$app_dir" --terreno-path "$repo_root" "$@"
  # Installs every workspace so the root `terreno` bin and each package's dependencies exist.
  (cd "$app_dir" && bun install)
  (cd "$app_dir/backend" && bun install)
  (cd "$app_dir/frontend" && bun install)
}

cd "$repo_root"
if [ "$BOOTSTRAP_SOURCE" = "checkout" ]; then
  step "compile this checkout"
  bun run compile
fi

# ---------------------------------------------------------------- full variant
app_dir="$work_dir/app"
step "generate the full app ($BOOTSTRAP_SOURCE)"
generate_app "$app_dir"
if [ "$BOOTSTRAP_SOURCE" = "checkout" ]; then
  # Type-checking only reaches packages the app imports, so check transitive packs directly.
  step "every vendored pack ships dist"
  for pack in "$app_dir"/vendor/terreno/*.tgz; do
    # Not grep -q: exiting at the first match kills tar with SIGPIPE, which pipefail reports as a failure.
    if ! tar tzf "$pack" | grep "^package/dist/" > /dev/null; then
      echo "$(basename "$pack") has no dist. Add dist to the files list in its package.json." >&2
      exit 1
    fi
  done
fi

# The generator writes the Note resource into the scaffold, so the app that boots below serves it.
# No backend runs yet, so the SDK step is skipped here and run once the backend is healthy.
step "terreno generate resource Note"
(cd "$app_dir" && bun x terreno generate resource Note \
  --field title:String:required --field body:String --field done:Boolean --skip sdk)

step "type-check the backend"
(cd "$app_dir/backend" && bun x tsc --noEmit)

step "run the generated Note route test"
(cd "$app_dir/backend" && bun test src/api/notes.test.ts)

# The Playwright step below runs this spec against the running stack.
step "copy the Notes spec into frontend/e2e"
cp "$repo_root/create-terreno-app/e2e/generated/notes.spec.ts" "$app_dir/frontend/e2e/notes.spec.ts"

step "run the generated backend tests"
(cd "$app_dir/backend" && bun run test)

step "boot with bun run dev (no MongoDB provided)"
# The default port needs no URI, so the app's own default applies; another port is pointed at a
# local replica set that terreno dev starts itself.
dev_mongo_uri=""
if [ "$MONGO_PORT" != "27017" ]; then
  dev_mongo_uri="mongodb://127.0.0.1:$MONGO_PORT/bootstrap_check?replicaSet=rs0"
fi
# Job control gives the background job its own process group and keeps SIGINT enabled for it.
set -m
(cd "$app_dir" && if [ -n "$dev_mongo_uri" ]; then export MONGO_URI="$dev_mongo_uri"; else unset MONGO_URI; fi; exec bun run dev) > "$dev_log" 2>&1 &
dev_pid=$!
set +m

wait_for() {
  local description="$1"
  shift
  local deadline=$((SECONDS + BOOT_TIMEOUT_SECONDS))
  until "$@" > /dev/null 2>&1; do
    if ! kill -0 "$dev_pid" 2> /dev/null; then
      echo "bun run dev exited before $description." >&2
      exit 1
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "Timed out after ${BOOT_TIMEOUT_SECONDS}s waiting for $description." >&2
      exit 1
    fi
    sleep 2
  done
}

health_is_ok() {
  curl -fsS http://127.0.0.1:4000/health | grep -q '"healthy": *true'
}
web_is_ok() {
  [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8082/)" = "200" ]
}

step "GET :4000/health returns healthy: true"
wait_for "the backend to report healthy" health_is_ok

step "GET :8082/ returns 200"
wait_for "the web app to answer" web_is_ok

step "regenerate the SDK online and type-check the frontend"
(cd "$app_dir/frontend" && bun run sdk && bun x tsc --noEmit)

step "export the web app for production (includes the generated Note resource)"
(cd "$app_dir/frontend" && bun x expo export --platform web --output-dir "$app_dir/web-export")
if [ ! -f "$app_dir/web-export/index.html" ]; then
  echo "expo export produced no index.html." >&2
  exit 1
fi

step "sign in as test@example.com through Better Auth"
sign_in_body="$(curl -fsS -X POST http://127.0.0.1:4000/api/auth/sign-in/email \
  -H 'content-type: application/json' \
  -d '{"email":"test@example.com","password":"testpassword123"}')"
token="$(printf '%s' "$sign_in_body" | bun -e 'const body = JSON.parse(await Bun.stdin.text()); process.stdout.write(body.token ?? "")')"
if [ -z "$token" ]; then
  echo "Sign-in returned no token: $sign_in_body" >&2
  exit 1
fi

step "POST /todos returns 201 and GET /todos lists it with the seeded todos"
todo_title="bootstrap-check-$$"
created_status="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:4000/todos \
  -H "authorization: Bearer $token" -H 'content-type: application/json' \
  -d "{\"title\":\"$todo_title\"}")"
if [ "$created_status" != "201" ]; then
  echo "POST /todos returned $created_status, expected 201." >&2
  exit 1
fi
curl -fsS http://127.0.0.1:4000/todos -H "authorization: Bearer $token" \
  | TODO_TITLE="$todo_title" bun -e '
    const body = JSON.parse(await Bun.stdin.text());
    const titles = (body.data ?? []).map((todo) => todo.title);
    if (!titles.includes(process.env.TODO_TITLE) || titles.length < 3) {
      console.error(`Expected the new todo plus two seeded todos, got: ${JSON.stringify(titles)}`);
      process.exit(1);
    }
  '

step "run the Playwright todos and notes specs (frontend/e2e)"
(
  cd "$app_dir/frontend"
  if [ "$(uname -s)" = "Linux" ] && [ -z "${SKIP_PLAYWRIGHT_DEPS:-}" ]; then
    bunx playwright install --with-deps chromium
  else
    bunx playwright install chromium
  fi
  bunx playwright test e2e/todos.spec.ts e2e/notes.spec.ts
)

step "SIGINT stops bun run dev within ${SHUTDOWN_TIMEOUT_SECONDS}s"
kill -INT -- "-$dev_pid"
deadline=$((SECONDS + SHUTDOWN_TIMEOUT_SECONDS))
while kill -0 "$dev_pid" 2> /dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "bun run dev still running ${SHUTDOWN_TIMEOUT_SECONDS}s after SIGINT." >&2
    exit 1
  fi
  sleep 1
done
dev_pid=""

step "ports 4000, 8082 and $MONGO_PORT refuse connections"
for port in "${APP_PORTS[@]}"; do
  if port_is_open "$port"; then
    echo "Port $port still accepts connections after shutdown." >&2
    exit 1
  fi
done

# -------------------------------------------------------------- minimal variant
minimal_dir="$work_dir/minimal"
step "generate the --minimal app ($BOOTSTRAP_SOURCE)"
generate_app "$minimal_dir" --minimal

step "minimal: type-check the backend"
(cd "$minimal_dir/backend" && bun x tsc --noEmit)

step "minimal: backend tests pass with no todo tests"
(cd "$minimal_dir/backend" && bun run test)

step "minimal: grep -ri todo finds nothing outside node_modules"
if grep -ril todo "$minimal_dir" --binary-files=without-match --exclude-dir=node_modules --exclude-dir=vendor \
  --exclude-dir=.git --exclude='bun.lock' --exclude='bun.lockb'; then
  echo "The --minimal app still mentions todo in the files above." >&2
  exit 1
fi

step "done"
echo "Bootstrap check passed ($BOOTSTRAP_SOURCE)."
