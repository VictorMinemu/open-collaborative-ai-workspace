#!/usr/bin/env bash
# Deploy a branch (default `staging`) to a staging install: docs/self-hosting/staging.md.
#   scripts/staging-deploy.sh [--dir /opt/ocw-staging] [--ref staging] [--backup]
# Refuses an install whose .env does not say OCW_IMAGE_TAG=staging, so it can never move a production install to an
# unreleased branch (production moves only by `pnpm ocw upgrade <tag>`). The one-shot migrate service upgrades the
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
git checkout --quiet --detach FETCH_HEAD
after=$(git rev-parse --short HEAD)
echo "staging: $before -> $after ($ref)"

if [ "$backup" = 1 ]; then
  node scripts/ocw.mjs backup --out "backups/pre-deploy-$after-$(date -u +%Y%m%dT%H%M%SZ)"
fi

docker compose --env-file .env build
docker compose --env-file .env up -d --wait
echo "staging: running $after"
