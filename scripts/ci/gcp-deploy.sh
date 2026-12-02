#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <terraform-preview|terraform-apply|backend-prod|backend-preview|tasks-prod|mcp-prod|cleanup-preview>" >&2
  exit 2
fi

action="$1"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

scripts/ci/validate-env.sh GCP_WIF_PROVIDER_PROD GCP_TF_ADMIN_SA_PROD GCP_CD_DEPLOYER_SA_PROD

export GCP_PROJECT_ID="${GCP_PROJECT_ID:-flourish-terreno}"
export GCP_BACKEND_REGION="${GCP_BACKEND_REGION:-us-central1}"
export GCP_BACKEND_SERVICE="${GCP_BACKEND_SERVICE:-terreno-backend-example}"
export GCP_TASKS_SERVICE="${GCP_TASKS_SERVICE:-terreno-backend-example-tasks}"
export GCP_TASKS_QUEUE="${GCP_TASKS_QUEUE:-terreno-example-jobs-v2}"
export GCP_TASKS_INVOKER_SA="${GCP_TASKS_INVOKER_SA:-terreno-jobs-invoker@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"
export GCP_BACKEND_RUNTIME_SA="${GCP_BACKEND_RUNTIME_SA:-terreno-backend-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"
export GCP_MCP_REGION="${GCP_MCP_REGION:-us-east1}"
export GCP_MCP_SERVICE="${GCP_MCP_SERVICE:-terreno-mcp}"
export TF_DEPLOYMENT="${TF_DEPLOYMENT:-terreno-prod}"
# Same bucket terraform creates as ${project_id}-example-documents.
export GCP_DOCUMENTS_BUCKET="${GCP_DOCUMENTS_BUCKET:-flourish-terreno-example-documents}"
# Vertex AI project for the example backend's server models. The backend only serves them to
# Google Workspace sign-ins on VERTEX_ALLOWED_EMAIL_DOMAINS; everyone else brings their own key.
export GCP_VERTEX_PROJECT="${GCP_VERTEX_PROJECT:-flourish-terreno}"

# shellcheck source=scripts/ci/github-deployment-lib.sh
source scripts/ci/github-deployment-lib.sh

# The Cloud Run service's own URL; preview tags hang off it. The stable deploy's public URLs
# (STABLE_BACKEND_URL, STABLE_FRONTEND_URL) are read by scripts/ci/backend-auth-env.sh.
backend_prod_url="https://terreno-backend-example-7knxlrnpqq-uc.a.run.app"

gcp_auth() {
  scripts/ci/gcp-auth.sh
}

# Infra Manager uploads only the --local-source directory. The root module in
# infra/flourish/ reaches the shared modules through its modules -> ../../terraform/modules
# symlink, so copy it with symlinks dereferenced (tar -h) into a self-contained
# source, leaving out local .terraform caches.
stage_terraform_source() {
  local staged
  staged="$(mktemp -d)"
  # $(...) does not inherit set -e, so fail explicitly on a partial copy.
  tar -C infra/flourish -chf - --exclude=.terraform --exclude=.terraform.lock.hcl . | tar -C "$staged" -xf - || return 1
  [ -f "$staged/main.tf" ] && [ -d "$staged/modules" ] && [ ! -L "$staged/modules" ] || return 1
  echo "$staged"
}

configure_registry() {
  local region="$1"
  gcloud auth configure-docker "${region}-docker.pkg.dev" --quiet
}

service_url() {
  local service="$1"
  gcloud run services describe "$service" \
    "--project=$GCP_PROJECT_ID" \
    "--region=$GCP_BACKEND_REGION" \
    --format='value(status.url)'
}

tagged_service_url() {
  local service="$1"
  local tag="$2"
  local canonical_url
  canonical_url="$(service_url "$service")"
  echo "https://${tag}---${canonical_url#https://}"
}

backend_runtime_sa_flag() {
  if gcloud iam service-accounts describe "$GCP_BACKEND_RUNTIME_SA" \
    "--project=$GCP_PROJECT_ID" >/dev/null 2>&1; then
    echo "--service-account=$GCP_BACKEND_RUNTIME_SA"
  fi
}

jobs_env_vars() {
  local tag="$1"
  local canonical_tasks_url
  local target_tasks_url
  canonical_tasks_url="$(service_url "$GCP_TASKS_SERVICE")"
  target_tasks_url="$canonical_tasks_url"
  if [ "$tag" != "prod" ]; then
    target_tasks_url="$(tagged_service_url "$GCP_TASKS_SERVICE" "$tag")"
  fi
  echo "JOBS_RUNNER=gcp-cloud-tasks,GCP_TASKS_PROJECT=${GCP_PROJECT_ID},GCP_TASKS_LOCATION=${GCP_BACKEND_REGION},GCP_TASKS_QUEUE=${GCP_TASKS_QUEUE},GCP_TASKS_PUBLIC_URL=${target_tasks_url},GCP_TASKS_OIDC_AUDIENCE=${canonical_tasks_url},GCP_TASKS_SERVICE_ACCOUNT_EMAIL=${GCP_TASKS_INVOKER_SA}"
}

deploy_backend() {
  local tag="$1"
  local image="${GCP_BACKEND_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_BACKEND_SERVICE}/${GCP_BACKEND_SERVICE}:${CIRCLE_SHA1}"
  if [ "${PREVIEW_IMAGES_READY:-}" != "1" ]; then
    configure_registry "$GCP_BACKEND_REGION"
    docker build --file example-backend/Dockerfile --tag "$image" .
    if [ "$tag" != "prod" ]; then
      SMOKE_IMAGE="$image" SMOKE_MODE=preview PR_NUMBER="$PR_NUMBER" \
        GITHUB_RUN_ID="${CIRCLE_WORKFLOW_ID:-circleci}" GITHUB_RUN_ATTEMPT=1 \
        .github/workflows/scripts/backend-container-smoke.sh
    fi
    docker push "$image"
  fi

  secrets="MONGO_URI=${GCP_BACKEND_SERVICE}-mongodb-uri:latest"
  # The Netlify web build uses Better Auth's bearer scheme; its social sign-in returns through the
  # OAuth one-time-token handoff to CORS_ORIGINS' /login. Cookie builds keep CROSS_DOMAIN_AUTH_COOKIES.
  env_vars="NODE_ENV=production,ADMIN_SPA_ENABLED=true,CROSS_DOMAIN_AUTH_COOKIES=true,BETTER_AUTH_OAUTH_HANDOFF=true,JOBS_START_WORKER=true,GCS_BUCKET=${GCP_DOCUMENTS_BUCKET},GOOGLE_VERTEX_PROJECT=${GCP_VERTEX_PROJECT},$(jobs_env_vars "$tag")"
  args=(
    run deploy "$GCP_BACKEND_SERVICE"
    "--project=$GCP_PROJECT_ID"
    "--region=$GCP_BACKEND_REGION"
    "--image=$image"
    "--port=3000"
    "--min-instances=0"
    "--max-instances=10"
    "--concurrency=80"
    "--timeout=300"
    --allow-unauthenticated
  )
  runtime_sa_flag="$(backend_runtime_sa_flag)"
  if [ -n "$runtime_sa_flag" ]; then
    args+=("$runtime_sa_flag")
  fi

  # Keep the fallback in sync with terraform variable announcements_upload_token.
  announcements_upload_secret="${GCP_BACKEND_SERVICE}-announcements-upload-token"
  if gcloud secrets versions access latest --secret="$announcements_upload_secret" >/dev/null 2>&1; then
    secrets+=",ANNOUNCEMENTS_UPLOAD_TOKEN=${announcements_upload_secret}:latest"
  else
    env_vars+=",ANNOUNCEMENTS_UPLOAD_TOKEN=terreno-example-announcement-upload"
  fi

  # Previews share the stable BETTER_AUTH_SECRET: oauth-proxy encrypts the OAuth state and the
  # returned profile with it, so a preview can finish a sign-in that stable's callback received.
  better_auth_secret="${GCP_BACKEND_SERVICE}-better-auth-secret"
  if gcloud secrets versions access latest --secret="$better_auth_secret" >/dev/null 2>&1; then
    secrets+=",BETTER_AUTH_SECRET=${better_auth_secret}:latest"
    env_vars+=",AUTH_PROVIDER=better-auth"
  fi
  # GOOGLE_*, GITHUB_* and APPLE_* for the providers whose secrets have a version (client IDs
  # only on previews).
  local oauth_secret
  while IFS= read -r oauth_secret; do
    secrets+=",${oauth_secret}"
  done < <(scripts/ci/backend-auth-env.sh secrets "$tag")

  local revision_suffix=""
  if [ "$tag" = "prod" ]; then
    args+=("--tag=$tag" "--memory=512Mi")
  else
    # Deploy untagged, then tag the new revision: tagging during deploy fails
    # when an older pr-* tag points at a revision that never became Ready.
    revision_suffix="pr${PR_NUMBER}-${CIRCLE_BUILD_NUM:-$(date +%s)}"
    args+=(--no-traffic --no-cpu-throttling --cpu-boost "--memory=1Gi" "--revision-suffix=$revision_suffix")
    env_vars+=",MONGO_DB_NAME=terreno-example-pr-${PR_NUMBER},SEED_DEFAULTS=true,GCS_FOLDER_PREFIX=pr-${PR_NUMBER}/"
    .github/workflows/scripts/rebuild-cloud-run-ready-traffic.sh "$GCP_BACKEND_SERVICE" "$GCP_BACKEND_REGION"
  fi
  # Adds the web and auth vars; CORS_ORIGINS can list two origins while stable moves domains,
  # so the value uses ";" as gcloud's delimiter (gcloud topic escaping).
  local env_flag_value
  env_flag_value="$(scripts/ci/backend-auth-env.sh gcloud-env "$tag" "$env_vars")"
  args+=("--set-secrets=$secrets" "--set-env-vars=${env_flag_value}")
  gcloud "${args[@]}"
  if [[ "$tag" == pr-* ]]; then
    gcloud run services update-traffic "$GCP_BACKEND_SERVICE" \
      "--project=$GCP_PROJECT_ID" \
      "--region=$GCP_BACKEND_REGION" \
      "--update-tags=${tag}=${GCP_BACKEND_SERVICE}-${revision_suffix}" \
      --quiet
    scripts/ci/wait-cloud-run-health.sh "$(tagged_service_url "$GCP_BACKEND_SERVICE" "$tag")"
  fi
}

deploy_tasks() {
  local tag="$1"
  local image="${GCP_BACKEND_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_TASKS_SERVICE}/${GCP_TASKS_SERVICE}:${CIRCLE_SHA1}"
  if [ "${PREVIEW_IMAGES_READY:-}" != "1" ]; then
    configure_registry "$GCP_BACKEND_REGION"
    docker build --file example-backend/Dockerfile --tag "$image" .
    docker push "$image"
  fi

  local env_vars="NODE_ENV=production,BACKEND_SERVICE=tasks,FLOURISH_SERVICE=${GCP_TASKS_SERVICE},JOBS_START_WORKER=false,$(jobs_env_vars "$tag")"
  local revision_suffix=""
  local args=(
    run deploy "$GCP_TASKS_SERVICE"
    "--project=$GCP_PROJECT_ID"
    "--region=$GCP_BACKEND_REGION"
    "--image=$image"
    "--port=3000"
    "--memory=512Mi"
    "--min-instances=0"
    "--max-instances=10"
    "--concurrency=20"
    "--timeout=1800"
    --no-allow-unauthenticated
  )
  if [ "$tag" = "prod" ]; then
    args+=("--tag=$tag")
    args+=(
      "--set-env-vars=$env_vars"
      "--set-secrets=MONGO_URI=${GCP_BACKEND_SERVICE}-mongodb-uri:latest"
    )
    gcloud "${args[@]}"
    return
  fi

  # Deploy untagged, then tag the new revision (same pattern as deploy_backend).
  revision_suffix="pr${PR_NUMBER}-tasks-${CIRCLE_BUILD_NUM:-$(date +%s)}"
  args+=(--no-traffic "--revision-suffix=$revision_suffix")
  env_vars+=",MONGO_DB_NAME=terreno-example-pr-${PR_NUMBER},PR_NUMBER=${PR_NUMBER}"
  .github/workflows/scripts/rebuild-cloud-run-ready-traffic.sh "$GCP_TASKS_SERVICE" "$GCP_BACKEND_REGION"
  # Langfuse was removed in 57.22; gcloud allows one secrets flag per deploy.
  gcloud run services update "$GCP_TASKS_SERVICE" \
    "--project=$GCP_PROJECT_ID" \
    "--region=$GCP_BACKEND_REGION" \
    "--remove-secrets=LANGFUSE_SECRET_KEY,LANGFUSE_PUBLIC_KEY" \
    --no-traffic \
    --quiet
  args+=(
    "--set-env-vars=$env_vars"
    "--update-secrets=MONGO_URI=${GCP_BACKEND_SERVICE}-mongodb-uri:latest"
  )
  gcloud "${args[@]}"
  if [[ "$tag" == pr-* ]]; then
    gcloud run services update-traffic "$GCP_TASKS_SERVICE" \
      "--project=$GCP_PROJECT_ID" \
      "--region=$GCP_BACKEND_REGION" \
      "--update-tags=${tag}=${GCP_TASKS_SERVICE}-${revision_suffix}" \
      --quiet
  fi
}

case "$action" in
  terraform-preview)
    scripts/ci/validate-env.sh PR_NUMBER
    export GCP_SERVICE_ACCOUNT="${GCP_TF_ADMIN_SA_PROD:-}"
    gcp_auth
    location="${GCP_INFRA_MANAGER_LOCATION:-us-central1}"
    preview_id="${TF_DEPLOYMENT}-pr${PR_NUMBER}-${CIRCLE_BUILD_NUM:-manual}"
    trap 'gcloud infra-manager previews delete "$preview_id" --location="$location" --project="$GCP_PROJECT_ID" --quiet || true' EXIT
    tf_source="$(stage_terraform_source)"
    preview_create_status=0
    gcloud infra-manager previews create "$preview_id" \
      "--project=$GCP_PROJECT_ID" \
      "--location=$location" \
      "--deployment=projects/${GCP_PROJECT_ID}/locations/${location}/deployments/${TF_DEPLOYMENT}" \
      "--service-account=projects/${GCP_PROJECT_ID}/serviceAccounts/${GCP_TF_ADMIN_SA_PROD}" \
      "--local-source=$tf_source" \
      --quiet || preview_create_status=$?
    # Dump errorCode/errorLogs even when create fails. gcloud often prints an
    # empty "failed while running step:" line and nothing else.
    gcloud infra-manager previews describe "$preview_id" \
      "--location=$location" \
      "--project=$GCP_PROJECT_ID" \
      --format='yaml(state,errorCode,errorLogs,buildResults)' || true
    if [ "$preview_create_status" -ne 0 ]; then
      exit "$preview_create_status"
    fi
    ;;
  terraform-apply)
    export GCP_SERVICE_ACCOUNT="${GCP_TF_ADMIN_SA_PROD:-}"
    gcp_auth
    location="${GCP_INFRA_MANAGER_LOCATION:-us-central1}"
    tf_source="$(stage_terraform_source)"
    gcloud infra-manager deployments apply "$TF_DEPLOYMENT" \
      "--project=$GCP_PROJECT_ID" \
      "--location=$location" \
      "--service-account=projects/${GCP_PROJECT_ID}/serviceAccounts/${GCP_TF_ADMIN_SA_PROD}" \
      "--local-source=$tf_source" \
      --quiet
    ;;
  backend-prod)
    export GCP_SERVICE_ACCOUNT="${GCP_CD_DEPLOYER_SA_PROD:-}"
    gcp_auth
    with_github_deployment example-backend-production "Backend production deploy" "$backend_prod_url" \
      deploy_backend prod
    ;;
  backend-preview)
    scripts/ci/validate-env.sh PR_NUMBER
    export GCP_SERVICE_ACCOUNT="${GCP_CD_DEPLOYER_SA_PROD:-}"
    gcp_auth
    # Both services ship the same image. Build and push it once, then deploy the
    # two Cloud Run services at the same time. Each deploy gets its own gcloud
    # config directory so the two processes do not rewrite one config.
    build_preview_images() {
      local tasks_image backend_image tasks_push backend_push tasks_status backend_status
      tasks_image="${GCP_BACKEND_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_TASKS_SERVICE}/${GCP_TASKS_SERVICE}:${CIRCLE_SHA1}"
      backend_image="${GCP_BACKEND_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_BACKEND_SERVICE}/${GCP_BACKEND_SERVICE}:${CIRCLE_SHA1}"
      configure_registry "$GCP_BACKEND_REGION"
      docker build --file example-backend/Dockerfile --tag "$tasks_image" --tag "$backend_image" .
      SMOKE_IMAGE="$backend_image" SMOKE_MODE=preview PR_NUMBER="$PR_NUMBER" \
        GITHUB_RUN_ID="${CIRCLE_WORKFLOW_ID:-circleci}" GITHUB_RUN_ATTEMPT=1 \
        .github/workflows/scripts/backend-container-smoke.sh
      docker push "$tasks_image" &
      tasks_push=$!
      docker push "$backend_image" &
      backend_push=$!
      tasks_status=0
      backend_status=0
      wait "$tasks_push" || tasks_status=$?
      wait "$backend_push" || backend_status=$?
      if [ "$tasks_status" -ne 0 ]; then
        return "$tasks_status"
      fi
      return "$backend_status"
    }
    copy_gcloud_config() {
      local dest="$1"
      local source_config="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}"
      mkdir -p "$dest"
      cp -a "$source_config"/. "$dest/"
    }
    deploy_backend_preview() {
      local tasks_config backend_config tasks_pid backend_pid tasks_status backend_status copy_status
      build_preview_images
      # The copies hold the deployer's gcloud credentials, so they are removed as soon as the
      # deploys finish, or as soon as a copy fails.
      tasks_config="$(mktemp -d)"
      backend_config="$(mktemp -d)"
      # Also covers a cancelled or killed step; the EXIT trap does not run in the deploy subshells.
      trap "rm -rf '$tasks_config' '$backend_config'" EXIT
      copy_status=0
      copy_gcloud_config "$tasks_config" || copy_status=$?
      if [ "$copy_status" -eq 0 ]; then
        copy_gcloud_config "$backend_config" || copy_status=$?
      fi
      if [ "$copy_status" -ne 0 ]; then
        rm -rf "$tasks_config" "$backend_config"
        trap - EXIT
        return "$copy_status"
      fi
      PREVIEW_IMAGES_READY=1 CLOUDSDK_CONFIG="$tasks_config" deploy_tasks "pr-${PR_NUMBER}" &
      tasks_pid=$!
      PREVIEW_IMAGES_READY=1 CLOUDSDK_CONFIG="$backend_config" deploy_backend "pr-${PR_NUMBER}" &
      backend_pid=$!
      tasks_status=0
      wait "$tasks_pid" || tasks_status=$?
      backend_status=0
      wait "$backend_pid" || backend_status=$?
      rm -rf "$tasks_config" "$backend_config"
      trap - EXIT
      if [ "$tasks_status" -ne 0 ]; then
        return "$tasks_status"
      fi
      return "$backend_status"
    }
    with_github_deployment "example-backend-preview-pr-${PR_NUMBER}" "Backend preview pr-${PR_NUMBER}" \
      "https://pr-${PR_NUMBER}---${backend_prod_url#https://}" \
      deploy_backend_preview
    ;;
  tasks-prod)
    export GCP_SERVICE_ACCOUNT="${GCP_CD_DEPLOYER_SA_PROD:-}"
    gcp_auth
    deploy_tasks prod
    ;;
  mcp-prod)
    export GCP_SERVICE_ACCOUNT="${GCP_CD_DEPLOYER_SA_PROD:-}"
    gcp_auth
    deploy_mcp() {
      configure_registry "$GCP_MCP_REGION"
      scripts/ci/validate-env.sh MCP_SENTRY_DSN
      image="${GCP_MCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${GCP_MCP_SERVICE}/${GCP_MCP_SERVICE}:${CIRCLE_SHA1}"
      docker build --file mcp-server/Dockerfile --tag "$image" .
      docker push "$image"
      gcloud run deploy "$GCP_MCP_SERVICE" \
        "--project=$GCP_PROJECT_ID" \
        "--region=$GCP_MCP_REGION" \
        "--image=$image" \
        --cpu=1 \
        --memory=512Mi \
        --min-instances=0 \
        --max-instances=10 \
        --concurrency=80 \
        --timeout=300 \
        --allow-unauthenticated \
        "--set-env-vars=SENTRY_DSN=${MCP_SENTRY_DSN}"
    }
    mcp_url="$(gcloud run services describe "$GCP_MCP_SERVICE" \
      "--project=$GCP_PROJECT_ID" \
      "--region=$GCP_MCP_REGION" \
      --format='value(status.url)' 2>/dev/null || true)"
    with_github_deployment mcp-production "MCP production deploy" "$mcp_url" deploy_mcp
    ;;
  cleanup-preview)
    scripts/ci/validate-env.sh PR_NUMBER
    export GCP_SERVICE_ACCOUNT="${GCP_CD_DEPLOYER_SA_PROD:-}"
    gcp_auth
    gcloud run services update-traffic "$GCP_BACKEND_SERVICE" \
      "--remove-tags=pr-${PR_NUMBER}" \
      "--region=$GCP_BACKEND_REGION" || true
    gcloud run services update-traffic "$GCP_TASKS_SERVICE" \
      "--remove-tags=pr-${PR_NUMBER}" \
      "--region=$GCP_BACKEND_REGION" || true
    export MONGO_URI
    MONGO_URI="$(gcloud secrets versions access latest --secret="${GCP_BACKEND_SERVICE}-mongodb-uri")"
    export MONGO_DB_NAME="terreno-example-pr-${PR_NUMBER}"
    node --input-type=module -e '
      import("mongodb").then(async ({MongoClient}) => {
        const client = new MongoClient(process.env.MONGO_URI);
        await client.connect();
        await client.db(process.env.MONGO_DB_NAME).dropDatabase();
        await client.close();
        console.info(`Dropped preview database ${process.env.MONGO_DB_NAME}`);
      });
    '
    ;;
  *)
    echo "Unknown GCP deploy action: $action" >&2
    exit 2
    ;;
esac
