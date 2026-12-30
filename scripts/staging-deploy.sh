#!/usr/bin/env bash
# Deploy a branch (default `staging`) to a staging install: docs/self-hosting/staging.md.
#   scripts/staging-deploy.sh [--dir /opt/ocw-staging] [--ref staging] [--backup]
# Refuses an install whose .env does not say OCW_IMAGE_TAG=staging, so it can never move a production install to an
# unreleased branch (production moves by stable tag). The one-shot migrate service upgrades the
# schema during `up`. --backup takes `ocw backup` first (about the size of the attachments bucket on disk).
set -euo pipefail

dir=/opt/ocw-staging
ref=staging
backup=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) dir="$2"; shift 2 ;;
    --ref) ref="$2"; shift 2 ;;
    --backup) backup=1; shift ;;
    *) echo "usage: $0 [--dir DIR] [--ref BRANCH] [--backup]" >&2; exit 2 ;;
  esac
done

cd "$dir"
# Compose gives shell variables precedence over .env. Do not let a shell
# configured for production redirect this deploy or overwrite a stable image.
if [ -n "${COMPOSE_PROJECT_NAME+x}${COMPOSE_FILE+x}${OCW_IMAGE_TAG+x}" ]; then
  echo "unset COMPOSE_PROJECT_NAME, COMPOSE_FILE and OCW_IMAGE_TAG before deploying staging" >&2
  exit 1
fi
if [ "$(grep -E '^OCW_IMAGE_TAG=' .env | tail -1 | cut -d= -f2-)" != "staging" ]; then
  echo "$dir/.env does not set OCW_IMAGE_TAG=staging: refusing to deploy a branch here" >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "$dir has local changes to tracked files: commit or discard them first" >&2
  exit 1
fi

git fetch --quiet origin "$ref"
before=$(git rev-parse --short HEAD)
git checkout --quiet --no-overwrite-ignore --detach FETCH_HEAD
revision=$(git rev-parse HEAD)
after=$(git rev-parse --short HEAD)
echo "staging: $before -> $after ($ref)"

if [ "$backup" = 1 ]; then
  node scripts/ocw.mjs backup --out "backups/pre-deploy-$after-$(date -u +%Y%m%dT%H%M%SZ)"
fi

docker compose --env-file .env build
# The cell first, while the API still takes its last answers (ADR-0192).
docker compose --env-file .env stop openclaw
docker compose --env-file .env up -d --wait

# Bind the tested checkout to the actual running containers. A failed deploy or
# a manual checkout must not make its code eligible for promotion.
receipt=$(git rev-parse --git-path ocw-staging-deployed)
{
  echo "$revision"
  docker compose --env-file .env ps -q api web openclaw | sort
} > "$receipt.tmp"
mv "$receipt.tmp" "$receipt"
echo "staging: running $after"
