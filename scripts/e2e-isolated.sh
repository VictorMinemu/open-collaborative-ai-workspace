#!/usr/bin/env bash
# Isolated e2e stack for executors. It never touches the owner's running demo: it uses its own database
# (ocw_e2e) in the existing compose postgres, Redis logical DB 9, API 127.0.0.1:4290, web 127.0.0.1:3290
# built into apps/web/.next-e2e, the fake model/MCP/ClawHub server (infra/fake-model) on 127.0.0.1:4291, its own
# Garage (attachments, ADR-0015) in the separate compose project `ocw-e2e-storage` on 127.0.0.1:4292. Several runs work
# at once, each on its own stack (scripts/e2e-lock.sh): an ordinary run takes the first free one of OCW_E2E_SLOTS
# (default 4; slot N ≥ 2 = its own disposable compose project on ports 4<N+1>89-98), a run with its own setup file,
# project and ports never waits, and only one run at a time uses the same checkout or the fixed-name proofs. CI uses it only for the real-cell proof (.github/workflows/cell-proof.yml).
#   bash scripts/e2e-isolated.sh [--keep-db] [--rebuild-web] [--sandbox] [playwright args...]
#   bash scripts/e2e-isolated.sh [--keep-db] [--sandbox] --cmd "<shell command run against the stack>"
# OCW_E2E_ENV_FILE selects a setup-generated env file (absolute or repo-relative) for this run and its
# compose commands. With a separate project, set COMPOSE_PROJECT_NAME in that file or the environment.
# Bot sandboxes (07.8-08, P-13): by default the API's sandboxd is the in-memory fake the fake server mounts at
# http://127.0.0.1:4291/__sandboxd (no Docker). `--sandbox` runs the REAL broker instead: it builds the `sbx` image as
# ocw-sandbox-sbx:e2e (and every other sandbox image the broker reads, once its Dockerfile and its env var exist), starts
# apps/sandboxd as a host process on 127.0.0.1:4293 with namespace `ocw-e2e` and a generated token, and removes every
# `ocw.namespace=ocw-e2e` container, volume and network (and the :e2e images) before the run and on exit.
# Mail (07.6-04, P-17): OCW_E2E_MAIL=1 also runs GreenMail (scripts/e2e-greenmail.sh) as container ocw-e2e-greenmail
# with IMAP on 127.0.0.1:4294 and SMTP on 127.0.0.1:4295 (OCW_E2E_IMAP_PORT / OCW_E2E_SMTP_PORT), exported to the specs,
# reachable by the API as host `greenmail` (OCW_EGRESS_TEST_HOSTS), removed on exit. Works together with --sandbox.
# Without the flag nothing mail-related starts. The fake ERP MCP is always on the fake server at /erp-mcp (bearer
# e2e-erp-token).
# Optional env (scripts/cell-proof.sh): OCW_E2E_API_HOST (API bind address, default 127.0.0.1; 0.0.0.0 only where a
# container must reach the API and the host is disposable, e.g. CI), OCW_E2E_CLAWHUB_URL (ClawHub the API proxies,
# default the fake); OCW_BUNDLED_PLUGINS and OCW_MOCK_MODEL_BASE_URL are kept over .env when the caller sets them.
# OCW_PRESIDIO_URL (07.2-13): the e2e API's Presidio analyzer is the caller's value or empty (off), never .env's, so a
# demo .env never points the e2e API at a real or internal Presidio; memory-proposals.spec runs once with a
# non-answering address (e.g. http://192.0.2.1:3000) to show the "Extended scan unavailable" warning.
set -euo pipefail
if [ "${OCW_ART_PROOF+x}" = x ]; then
  case "$-" in *x*) set +x; echo "artifact proof refuses shell tracing" >&2; exit 1 ;; esac
  umask 077
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."

E2E_DB=ocw_e2e          # the ONLY database this script may drop; never parameterised
E2E_REDIS_DB=9
# Ports, the storage project and the sandbox namespace take OCW_E2E_* overrides only so that CI runs this harness next
# to other workflows on one Docker daemon (.woodpecker/sandbox.yaml, its slot in infra/ci/README.md); locally keep the
# defaults.
API_PORT="${OCW_E2E_API_PORT:-4290}"   # Node fetch blocks some ports (e.g. 4190); 4290/3290 are verified usable
WEB_PORT="${OCW_E2E_WEB_PORT:-3290}"
FAKE_PORT="${OCW_E2E_FAKE_PORT:-4291}"   # fake model + fake MCP (/mcp, bearer FAKE_MCP_TOKEN) + fake ClawHub (/api/v1/*)
STORAGE_PORT="${OCW_E2E_STORAGE_PORT:-4292}"   # Garage S3 API of the harness's own compose project
STORAGE_PROJECT="${OCW_E2E_STORAGE_PROJECT:-ocw-e2e-storage}"   # the ONLY compose project this script runs lifecycle commands on
WEB_DIST=.next-e2e
LOCK=/tmp/ocw-e2e.lock   # the machine lock: slot 1 and every proof with fixed names
slot=1                   # 2 and up: this run's own Postgres, Redis and Garage, removed on exit
SANDBOX_PORT="${OCW_E2E_SANDBOX_PORT:-4293}"   # --sandbox: the real sandboxd broker (host process, loopback)
SANDBOX_NS="${OCW_E2E_SANDBOX_NS:-ocw-e2e}"    # --sandbox: the ONLY label namespace this script removes
mail=0; [ "${OCW_E2E_MAIL:-0}" = 1 ] && mail=1   # OCW_E2E_MAIL=1: GreenMail (scripts/e2e-greenmail.sh)
IMAP_PORT="${OCW_E2E_IMAP_PORT:-4294}"   # OCW_E2E_MAIL=1: GreenMail IMAP (loopback)
SMTP_PORT="${OCW_E2E_SMTP_PORT:-4295}"   # OCW_E2E_MAIL=1: GreenMail SMTP (loopback)
greenmail() { OCW_E2E_IMAP_PORT="$IMAP_PORT" OCW_E2E_SMTP_PORT="$SMTP_PORT" bash scripts/e2e-greenmail.sh "$@"; }
# Default mode: the fake sandboxd behind this fixed, loopback-only test token (never a real broker's token).
FAKE_SANDBOX_TOKEN=e2e-sandbox-token-0123456789abcdef0123456789

keep_db=0; rebuild_web=0; sandbox=0; cmd=""; args=()
artifact=0; artifact_compose=0; artifact_tls_pid=""
if [ "${OCW_ART_PROOF+x}" = x ]; then artifact=1; fi
while [ $# -gt 0 ]; do
  case "$1" in
    --artifact-compose) artifact_compose=1 ;;
    --keep-db) keep_db=1 ;;
    --rebuild-web) rebuild_web=1 ;;
    --sandbox) sandbox=1 ;;
    --cmd) cmd="${2:?--cmd needs a command}"; shift ;;
    *) args+=("$1") ;;
  esac
  shift
done
# Validate selection before consulting a setup file, claiming a slot or starting services.
if [ "$artifact_compose" -eq 1 ] || [ "$artifact" -eq 1 ]; then
  [ "${OCW_ART_PROOF:-}" = 1 ] && [ -n "${PRIVATE_RUN_DIR:-}" ] && [ "$keep_db" -eq 0 ] &&
    [ "$sandbox" -eq 0 ] && [ "$mail" -eq 0 ] && [ -z "$cmd" ] ||
    { echo "Invalid isolated artifact proof" >&2; exit 1; }
  if [ "$artifact_compose" -eq 0 ]; then
    node scripts/gate/artifact-tls.mjs --select ${args[@]+"${args[@]}"}
    [ -n "${OCW_E2E_ENV_FILE:-}" ] && [ -f "$OCW_E2E_ENV_FILE" ] ||
      { echo "Invalid artifact setup" >&2; exit 1; }
  fi
  if [ "$artifact_compose" -eq 1 ]; then exec 8>&1; fi
  exec >/dev/null 2>&1
elif [ "${#args[@]}" -gt 0 ] || [ -n "$cmd" ]; then
  printf '%s' "$cmd" | node scripts/gate/artifact-tls.mjs --select ${args[@]+"${args[@]}"}
fi
messaging="${OCW_E2E_MESSAGING:-0}"
api_entry=src/main.ts
messaging_headless=0
if [ "$messaging" = 1 ] && [ "${OCW_KEYS_PRIVATE:-0}" = 1 ]; then
  echo "e2e-isolated: choose one isolated profile"; exit 1
fi
if [ "$messaging" = 1 ]; then
  [ -n "${OCW_E2E_ENV_FILE:-}" ] && [ -n "${OCW_E2E_STORAGE_PROJECT:-}" ] && [ -n "${COMPOSE_PROJECT_NAME:-}" ] &&
    [ "$sandbox" = 0 ] && [ "$mail" = 0 ] && [ "${OCW_E2E_ENV_FILE##*/}" != .env ] ||
    { echo "e2e-isolated: messaging needs an explicit disposable environment and two projects"; exit 1; }
  selected_project="$COMPOSE_PROJECT_NAME"
  case "$cmd" in
    "node --test infra/messaging/broker-smoke.test.mjs"|"node --test infra/messaging/cell-smoke.test.mjs")
      messaging_headless=1 ;;
  esac
  export PLAYWRIGHT_NO_COPY_PROMPT=1 NEXT_TELEMETRY_DISABLED=1 GOMAXPROCS=2 RAYON_NUM_THREADS=2
fi
background_proof=0
pull_policy=()
if [ "$cmd" = "bash scripts/background-cell-proof.sh" ]; then
  [ "$messaging" != 1 ] && [ "${OCW_KEYS_PRIVATE:-0}" != 1 ] && [ "$sandbox" -eq 0 ] && [ "$mail" -eq 0 ] && [ "$keep_db" -eq 0 ] && [ "$rebuild_web" -eq 0 ] \
    || { echo "e2e-isolated: the offline proof requires a fresh, dedicated stack"; exit 1; }
  background_proof=1
  pull_policy=(--pull never)
fi
# The packaged desktop deliberately disconnects its own loopback transport.
# Pin only this dedicated API's issuer to that switch. The fixture and web
# clients keep using the ordinary, unswitched test address.
readonly packaged_folders="${OCW_E2E_PACKAGED_FOLDERS:-0}"
valid_packaged_folders() {
  [[ "$packaged_folders" == 1 && -n "$cmd" && "$background_proof" == 0 &&
     "$messaging" == 0 && "${OCW_KEYS_PRIVATE:-0}" == 0 && "$mail" == 0 && "$sandbox" == 0 &&
     "${OCW_E2E_ENV_FILE:-}" == /* && "${OCW_E2E_ENV_FILE##*/}" != .env &&
     "${COMPOSE_PROJECT_NAME:-}" =~ ^ocw-folders-[a-z0-9-]{6,}$ &&
     "$STORAGE_PROJECT" == "$COMPOSE_PROJECT_NAME-storage" &&
     "${OCW_E2E_STORAGE_PROJECT:-}" == "$STORAGE_PROJECT" &&
     "${OCW_E2E_API_HOST:-127.0.0.1}" == 127.0.0.1 && "${OCW_E2E_FOLDER_LINK_PORT:-}" == 6397 &&
     "$API_PORT" =~ ^63[0-9]{2}$ && "$WEB_PORT" =~ ^63[0-9]{2}$ &&
     "$API_PORT" != 6397 && "$WEB_PORT" != 6397 && "$WEB_PORT" != "$API_PORT" ]]
}
if [ "$packaged_folders" != 0 ]; then
  valid_packaged_folders || { echo "e2e-isolated: invalid packaged folder profile"; exit 1; }
  readonly folder_project="$COMPOSE_PROJECT_NAME"
fi
E2E_ENV_FILE="${OCW_E2E_ENV_FILE:-.env}"
case "$E2E_ENV_FILE" in /*) ;; *) E2E_ENV_FILE="$PWD/$E2E_ENV_FILE" ;; esac
[ "$artifact_compose" -eq 1 ] || [ -f "$E2E_ENV_FILE" ] || { echo "e2e-isolated: selected env file missing (pnpm setup:env)"; exit 1; }
readonly E2E_ENV_FILE E2E_DB E2E_REDIS_DB

# ---------------------------------------------------------------- lock (portable)
. scripts/e2e-lock.sh
wait_lock "$E2E_LOCK_DIR/ocw-e2e.checkout-$(printf '%s' "$PWD" | cksum | cut -d' ' -f1).lock" 7 "another run in this checkout"
ordinary=1 dedicated=""
fixed_names="$artifact$artifact_compose$sandbox$mail$background_proof${OCW_KEYS_PRIVATE:-0}${OCW_CHMU_EVIDENCE:-0}"
case "$fixed_names$messaging$packaged_folders" in *[!0]*) ordinary=0 ;; esac
case "${args[*]-}" in *chmu* | *mini-app* | *delg-public* | *keys*) ordinary=0 ;; esac
if [ "$ordinary" -eq 1 ]; then dedicated="$(dedicated_stack "$E2E_ENV_FILE" || true)"; fi
# A run that names any part of its stack, a command or a kept database means the default stack exactly.
if [ "$keep_db" -eq 1 ] || [ -n "$cmd" ] || [ -n "${COMPOSE_PROJECT_NAME:-}" ] ||
  [ -n "$(env | grep -E '^OCW_E2E_(ENV_FILE|API_HOST|[A-Z]+_PORT|STORAGE_PROJECT|SANDBOX_NS)=.' || true)" ]; then
  ordinary=0
fi
if [ -n "$dedicated" ]; then
  wait_lock "$E2E_LOCK_DIR/ocw-e2e.project-$dedicated.lock" 9 "another run on this project"
elif [ "$ordinary" -eq 1 ]; then
  claim_slot "${OCW_E2E_SLOTS:-4}"
  slot="$E2E_SLOT"
else
  wait_lock "$LOCK" 9 "the shared stack"
fi
if [ "$slot" -gt 1 ]; then
  slot_base=$((4200 + (slot - 1) * 100))
  WEB_PORT=$((slot_base + 89)) API_PORT=$((slot_base + 90)) FAKE_PORT=$((slot_base + 91))
  STORAGE_PORT=$((slot_base + 92)) SANDBOX_PORT=$((slot_base + 93))
  STORAGE_PROJECT="ocw-e2e-slot-$slot-storage"
  echo "e2e-isolated: slot $slot, API 127.0.0.1:$API_PORT, web 127.0.0.1:$WEB_PORT"
fi

# ---------------------------------------------------------------- keep the Mac awake (macOS)
# A sleep mid-run freezes the browser, the API and Playwright together, and on wake the test that was running fails,
# usually on its timeout, as if the product hung (07.2 gate: a 38 s lid-close sleep timed out memory-files on desktop;
# the same run had idle-slept 17 s three minutes earlier). caffeinate -i blocks idle sleep while this script runs.
# Closing the lid on battery still sleeps, so cleanup lists every sleep that happened during the run.
run_started="$(date '+%Y-%m-%d %H:%M:%S')"
if command -v caffeinate >/dev/null 2>&1; then caffeinate -i -w $$ & fi
report_sleeps() {
  command -v pmset >/dev/null 2>&1 || return 0
  local slept
  slept="$(pmset -g log 2>/dev/null | awk -v since="$run_started" '/Entering Sleep state/ && ($1 " " $2) >= since' || true)"
  [ -n "$slept" ] || return 0
  echo "e2e-isolated: WARNING the Mac slept during this run; a test that failed at one of these times failed on wake,"
  echo "e2e-isolated: not because of the product (pmset -g log):"
  printf '%s\n' "$slept" | sed -E 's/^([0-9-]+ [0-9:]+) [+-][0-9]+[[:space:]]+Sleep[[:space:]]+/  \1  /'
}

# Both artifact runners share the machine lock, including setup and teardown.
if [ "$artifact_compose" -eq 1 ]; then
  trap release_lock EXIT
  OCW_ART_LOCK_OWNER=$$ node scripts/gate/compose-gate.mjs ${args[@]+"${args[@]}"} >&8
  exit "$?"
fi
private_keys=0
if [ "$artifact" -eq 1 ]; then
  trap release_lock EXIT
  received=0
  while IFS= read -r -d '' assignment; do
    if [ "$assignment" = complete ]; then received=1; break; fi
    export "$assignment"
  done < <(node scripts/gate/artifact-tls.mjs --claim)
  [ "$received" = 1 ] || exit 1
  RUN_DIR="$PRIVATE_RUN_DIR/proof/services"
  mkdir -m 700 "$RUN_DIR"
  : > "$RUN_DIR/empty.env"
  pull_policy=(--pull never)
  export PLAYWRIGHT_NO_COPY_PROMPT=1 NEXT_TELEMETRY_DISABLED=1
elif [ "${OCW_KEYS_PRIVATE:-0}" = 1 ]; then
  # Under the machine lock, before any cleanup trap, destructive reset or project adoption.
  [ "$keep_db" -eq 0 ] && [ -z "$cmd" ] || { release_lock; exit 1; }
  node scripts/keys-e2e.mjs --claim || { release_lock; exit 1; }
  if [ "${OCW_KEYS_ISSUER:-off}" = probe ]; then
    trap release_lock EXIT
    status=0
    node scripts/keys-issuer.mjs --internal-probe || status=$?
    node scripts/keys-e2e.mjs --released || status=1
    exit "$status"
  fi
  private_keys=1
  RUN_DIR="$OCW_KEYS_RUN_DIR"
  WEB_DIST=".next-e2e/keys-${OCW_KEYS_BLOCK}"
else
  RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ocw-e2e.XXXXXX")"
fi
stop_pid() {
  [ -f "$1" ] || return 0
  local pid; pid="$(cat "$1")"
  pkill -TERM -P "$pid" 2>/dev/null || true
  kill -TERM "$pid" 2>/dev/null || true
}
project_compose() {
  if [ "$artifact" -eq 1 ]; then
    docker compose --env-file "$RUN_DIR/empty.env" -p "$COMPOSE_PROJECT_NAME" -f compose.yaml "$@"
  elif [ "$messaging" = 1 ]; then
    docker compose --env-file "$E2E_ENV_FILE" -f compose.yaml -f "$RUN_DIR/messaging-project.yaml" "$@"
  elif [ "$private_keys" -eq 1 ]; then
    docker compose --env-file "$E2E_ENV_FILE" -f compose.yaml -f "$RUN_DIR/data-net.yaml" "$@"
  else
    docker compose --env-file "$E2E_ENV_FILE" "$@"
  fi
}
storage() {
  if [ "$artifact" -eq 1 ]; then
    docker compose --env-file "$RUN_DIR/empty.env" -p "$STORAGE_PROJECT" -f compose.yaml "$@"
  elif [ "$messaging" = 1 ]; then
    docker compose --env-file "$E2E_ENV_FILE" -p "$STORAGE_PROJECT" -f compose.yaml -f "$RUN_DIR/messaging-storage.yaml" "$@"
  elif [ "$private_keys" -eq 1 ]; then
    docker compose --env-file "$E2E_ENV_FILE" -p "$STORAGE_PROJECT" -f compose.yaml -f "$RUN_DIR/storage-net.yaml" "$@"
  else
    project_compose -p "$STORAGE_PROJECT" -f compose.yaml "$@"
  fi
}
storage_started=0
slot_started=0
proof_databases=0
# --sandbox: images this script builds (tag :e2e, label ocw.namespace=ocw-e2e). Each row: Dockerfile, build context, tag,
# and the broker variable that reads it; a row is built only when its Dockerfile exists and apps/sandboxd reads its
# variable, so the browser and egress images join once their broker plans (07.8-12/13) wire them.
SANDBOX_IMAGES=(
  "infra/sandbox/sbx/Dockerfile infra/sandbox/sbx ocw-sandbox-sbx:e2e OCW_SANDBOX_SBX_IMAGE"
  "infra/sandbox/browser/Dockerfile . ocw-sandbox-brw:e2e OCW_SANDBOX_BRW_IMAGE"
  "infra/sandbox/egress/Dockerfile . ocw-sandbox-egress:e2e OCW_SANDBOX_EGRESS_IMAGE"
)
if [ "$private_keys" -eq 1 ]; then
  for i in "${!SANDBOX_IMAGES[@]}"; do
    SANDBOX_IMAGES[$i]="${SANDBOX_IMAGES[$i]/:e2e/:$OCW_KEYS_IMAGE_TAG}"
  done
fi
sandbox_objects() {
  { docker ps -aq --filter "label=ocw.namespace=$SANDBOX_NS"
    docker volume ls -q --filter "label=ocw.namespace=$SANDBOX_NS"
    docker network ls -q --filter "label=ocw.namespace=$SANDBOX_NS"; } 2>/dev/null | wc -l | tr -d ' '
}
# Removes every object of the e2e namespace by label (never a prune, never another namespace).
sandbox_clean() {
  local ids
  ids="$(docker ps -aq --filter "label=ocw.namespace=$SANDBOX_NS")"
  if [ -n "$ids" ]; then docker rm -f $ids >/dev/null 2>&1 || true; fi
  ids="$(docker volume ls -q --filter "label=ocw.namespace=$SANDBOX_NS")"
  if [ -n "$ids" ]; then docker volume rm -f $ids >/dev/null 2>&1 || true; fi
  ids="$(docker network ls -q --filter "label=ocw.namespace=$SANDBOX_NS")"
  if [ -n "$ids" ]; then docker network rm $ids >/dev/null 2>&1 || true; fi
}
sandbox_images_rm() {
  local row tag
  for row in "${SANDBOX_IMAGES[@]}"; do
    set -- $row; tag="$3"
    docker image rm -f "$tag" >/dev/null 2>&1 || true
  done
}
cleanup() {
  local code=$?
  stop_pid "$RUN_DIR/web.pid"; stop_pid "$RUN_DIR/api.pid"; stop_pid "$RUN_DIR/fake.pid"; stop_pid "$RUN_DIR/tei.pid"
  if [ "$sandbox" -eq 1 ]; then
    stop_pid "$RUN_DIR/sandboxd.pid"
    sandbox_clean
    sandbox_images_rm
    left="$(sandbox_objects)"
    if [ "$left" != "0" ]; then
      echo "e2e-isolated: FAIL $left object(s) labelled ocw.namespace=$SANDBOX_NS left after cleanup"; code=1
    else
      echo "e2e-isolated: no ocw.namespace=$SANDBOX_NS object left; :e2e sandbox images removed"
    fi
  fi
  if [ "$mail" -eq 1 ]; then greenmail stop; fi
  if [ "$artifact" -eq 1 ]; then
    local cleaned=1
    for file in "$RUN_DIR"/*.pid; do
      [ -f "$file" ] || continue
      local child; child="$(cat "$file")"
      for _ in $(seq 1 100); do
        kill -0 "$child" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$child" 2>/dev/null; then cleaned=0; fi
    done
    if [ -n "$artifact_tls_pid" ]; then
      kill -TERM "$artifact_tls_pid" 2>/dev/null || cleaned=0
      wait "$artifact_tls_pid" || cleaned=0
    fi
    if [ "$storage_started" -eq 1 ]; then storage down -v || cleaned=0; fi
    if [ "$proof_databases" -eq 1 ]; then project_compose down -v || cleaned=0; fi
    node scripts/gate/artifact-tls.mjs --release "$cleaned" "$code" || code=1
    release_lock
    exit "$code"
  fi
  if [ "$private_keys" -eq 1 ]; then
    if [ "${OCW_KEYS_ISSUER:-off}" = verify ]; then
      node scripts/keys-issuer.mjs --internal-stop || code=1
    fi
    if storage down -v >/dev/null 2>&1 && project_compose -p "$COMPOSE_PROJECT_NAME" down -v >/dev/null 2>&1; then
      node scripts/keys-e2e.mjs --released || code=1
    else
      code=1
    fi
  elif [ "$slot" -gt 1 ]; then
    if [ "$slot_started" -eq 1 ]; then
      storage down -v >/dev/null 2>&1 || true
      project_compose down -v >/dev/null 2>&1 || true
    fi
  elif [ "$storage_started" -eq 1 ]; then storage stop garage >/dev/null 2>&1 || true; fi
  if [ "$proof_databases" -eq 1 ]; then project_compose stop postgres redis >/dev/null 2>&1 || true; fi
  release_lock
  report_sleeps
  echo "e2e-isolated: logs in $RUN_DIR"
  exit "$code"
}
trap cleanup EXIT
if [ "$private_keys" -eq 1 ]; then
  # Preserve the stage number only. Never print argv, service output or any environment entries.
  trap 'printf "%s\n" "$LINENO" > "$RUN_DIR/failed-line"' ERR
fi
trap 'exit 130' INT TERM

# ---------------------------------------------------------------- environment (demo values → e2e values)
# The caller's values of these win over .env (the real-cell proof sets them).
# An installed-cell proof needs no browser, external registry or real
# providers. Check the generated environment before it reaches this shell.
if [ "$background_proof" -eq 1 ]; then
  proof_plan="$(node scripts/background-proof-host.mjs --prepare)"
  read -r OCW_E2E_BACKGROUND_IMAGE OCW_E2E_BACKGROUND_RUN <<< "$proof_plan"
  export OCW_E2E_BACKGROUND_IMAGE OCW_E2E_BACKGROUND_RUN OCW_BUNDLED_PLUGINS=none
  export OCW_MOCK_MODEL_BASE_URL=http://127.0.0.1:18999/v1
fi
caller_keep=()
for v in OCW_BUNDLED_PLUGINS OCW_MOCK_MODEL_BASE_URL; do
  if [ -n "${!v-}" ]; then caller_keep+=("$v=${!v}"); fi
done
caller_presidio="${OCW_PRESIDIO_URL-}"
if [ "$messaging" = 1 ]; then
  # Parse only setup values. Nothing in the file is executed by the shell.
  received=0
  while IFS= read -r -d '' assignment; do
    if [ "$assignment" = complete ]; then received=1; break; fi
    export "$assignment"
  done < <(node infra/messaging/isolated.mjs --environment 3>&1)
  [ "$received" = 1 ] || exit 1
  export OCW_MESSAGING_EVIDENCE_DIR="${OCW_MESSAGING_EVIDENCE_DIR:-${E2E_ENV_FILE%/*}/evidence}"
elif [ "$artifact" -eq 1 ]; then
  # Only the setup values admitted under the lock above. No sourced shell input.
  caller_keep=()
  caller_presidio=""
else
  set -a; . "$E2E_ENV_FILE"; set +a
fi
if [ "$slot" -gt 1 ]; then
  # The setup file describes the shared database. This slot has its own server with the same generated credentials.
  export COMPOSE_PROJECT_NAME="ocw-e2e-slot-$slot" OCW_POSTGRES_PORT=$((slot_base + 97)) OCW_REDIS_PORT=$((slot_base + 98))
  for v in DATABASE_URL AUTH_DATABASE_URL MIGRATE_SUPERUSER_URL MIGRATOR_DATABASE_URL; do
    export "$v=$(moved_url "${!v}" "$OCW_POSTGRES_PORT")"
  done
  export REDIS_URL="$(moved_url "$REDIS_URL" "$OCW_REDIS_PORT")"
fi
if [ "$packaged_folders" -eq 1 ]; then
  valid_packaged_folders && [ "$COMPOSE_PROJECT_NAME" = "$folder_project" ] &&
    [ "$OCW_E2E_ENV_FILE" = "$E2E_ENV_FILE" ] && [ "$OCW_E2E_API_PORT" = "$API_PORT" ] &&
    [ "$OCW_E2E_WEB_PORT" = "$WEB_PORT" ] ||
    { echo "e2e-isolated: changed packaged folder profile"; exit 1; }
fi
if [ "$messaging" = 1 ]; then
  [ "$COMPOSE_PROJECT_NAME" = "$selected_project" ] && [ "$STORAGE_PROJECT" = "$OCW_E2E_STORAGE_PROJECT" ] ||
    { echo "e2e-isolated: wrong messaging project"; exit 1; }
  # No daemon-wide address pool changes. Docker rejects an occupied range before starting a service.
  block="${COMPOSE_PROJECT_NAME##*-}"
  prefix="10.$((253 - block / 256)).$((block % 256))"
  printf 'networks: {default: {ipam: {config: [{subnet: "%s.0/28"}]}}}\n' "$prefix" >"$RUN_DIR/messaging-project.yaml"
  printf 'networks: {default: {ipam: {config: [{subnet: "%s.16/28"}]}}}\n' "$prefix" >"$RUN_DIR/messaging-storage.yaml"
  api_entry=src/testing-messaging-e2e.ts
  export OCW_E2E_MESSAGING_KEY
  OCW_E2E_MESSAGING_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  export OCW_E2E_ADMIN_NAME="Fixture Admin" OCW_E2E_ORG="Fixture Workspace"
  export OCW_E2E_MESSAGING_RUN=$RUN_DIR
  unset OCW_E2E_SCREENSHOT_DIR DEBUG FAKE_MODEL_DEBUG
fi
# An explicitly selected project gets its own Garage unless the caller already chose one.
if [ -n "${OCW_E2E_ENV_FILE:-}" ] && [ -n "${COMPOSE_PROJECT_NAME:-}" ] && [ -z "${OCW_E2E_STORAGE_PROJECT:-}" ]; then
  STORAGE_PROJECT="${COMPOSE_PROJECT_NAME}-e2e-storage"
fi
for kv in ${caller_keep[@]+"${caller_keep[@]}"}; do export "${kv?}"; done
export OCW_PRESIDIO_URL="$caller_presidio"
# 07.13.1.1.5 (D-10): the runner never inherits a demo's self-hosted Whisper engine (the `whisper` profile), so
# Settings › Dictation offers no Self-hosted Whisper in e2e, as in CI.
export OCW_WHISPER_URL="" OCW_WHISPER_MODEL=""
# ADR-0164: nor its recording transcriber.
export OCW_TRANSCRIBE_URL=""
swap_path() { OCW_LOCAL_ADDRESS="$1" node -e 'const u=new URL(process.env.OCW_LOCAL_ADDRESS); u.pathname="/"+process.argv[1]; process.stdout.write(u.toString())' "$2"; }
E2E_DATABASE_URL="$(swap_path "$DATABASE_URL" "$E2E_DB")"
E2E_AUTH_DATABASE_URL="$(swap_path "$AUTH_DATABASE_URL" "$E2E_DB")"
E2E_SUPERUSER_URL="$(swap_path "$MIGRATE_SUPERUSER_URL" "$E2E_DB")"
E2E_MIGRATOR_URL="$(swap_path "$MIGRATOR_DATABASE_URL" "$E2E_DB")"
E2E_REDIS_URL="$(swap_path "$REDIS_URL" "$E2E_REDIS_DB")"
for u in "$E2E_DATABASE_URL" "$E2E_AUTH_DATABASE_URL" "$E2E_SUPERUSER_URL" "$E2E_MIGRATOR_URL"; do
  case "$u" in */"$E2E_DB"|*/"$E2E_DB"\?*) ;; *) echo "e2e-isolated: refusing, URL does not target $E2E_DB"; exit 1 ;; esac
done
export DATABASE_URL="$E2E_DATABASE_URL" AUTH_DATABASE_URL="$E2E_AUTH_DATABASE_URL" REDIS_URL="$E2E_REDIS_URL"
export MIGRATE_SUPERUSER_URL="$E2E_SUPERUSER_URL" MIGRATOR_DATABASE_URL="$E2E_MIGRATOR_URL"
export OCW_PUBLIC_API_URL="http://127.0.0.1:$API_PORT" OCW_PUBLIC_WEB_URL="http://127.0.0.1:$WEB_PORT"
export OCW_TRUSTED_ORIGINS="" OCW_MODEL_PROVIDER=mock HOST="${OCW_E2E_API_HOST:-127.0.0.1}" PORT="$API_PORT"
# Every spec signs real browsers in from 127.0.0.1; production keeps the default (30/min).
export OCW_SIGNIN_RATE_LIMIT_PER_MINUTE="${OCW_SIGNIN_RATE_LIMIT_PER_MINUTE:-600}"
# The search specs type and filter as one user many times a minute; production keeps 30/min/user (P-11).
export OCW_SEARCH_RATE_LIMIT_PER_MINUTE="${OCW_SEARCH_RATE_LIMIT_PER_MINUTE:-600}"
export OCW_E2E_BASE_URL="$OCW_PUBLIC_WEB_URL" OCW_E2E_API_URL="$OCW_PUBLIC_API_URL" OCW_API_URL="$OCW_PUBLIC_API_URL"
# The marketplace and MCP specs: the API proxies the fake ClawHub; the simulated cell probes the fake MCP.
export OCW_E2E_FAKE_URL="http://127.0.0.1:$FAKE_PORT" OCW_CLAWHUB_URL="${OCW_E2E_CLAWHUB_URL:-http://127.0.0.1:$FAKE_PORT}"
export OCW_E2E_FAKE_MCP_TOKEN="e2e-mcp-token"
# Per-member connectors (07.4-13): the API reaches the fake OAuth MCP server by the name an admin registers
# (http://fake-mcp:4291/mcp-oauth/mcp) through its egress guard; 07.19 (D-07): the fake FX sources the same way
# (fake-fx); 07.26 (D-25): the fake MCP registry (fake-registry); 07.27 (D-29, D-50): the fake Git forge of the skills
# import (fake-forge.test). TEST-ONLY: the API refuses this variable when NODE_ENV is production, and only this script
# exports it.
export OCW_EGRESS_TEST_HOSTS="fake-mcp=127.0.0.1,fake-rest=127.0.0.1,fake-fx=127.0.0.1,fake-registry=127.0.0.1,fake-forge.test=127.0.0.1,127.0.0.1=127.0.0.1"
# Mail automations (07.6-04): with OCW_E2E_MAIL=1 an admin registers the mailbox at greenmail:<IMAP port>.
if [ "$mail" -eq 1 ]; then
  export OCW_EGRESS_TEST_HOSTS="$OCW_EGRESS_TEST_HOSTS,greenmail=127.0.0.1"
  export OCW_E2E_IMAP_PORT="$IMAP_PORT" OCW_E2E_SMTP_PORT="$SMTP_PORT"
fi
# AI chats (Phase 5, P-08/P-12): the API's ChatGPT plan (Responses API + SIWC), mock backend and AI web search all
# point at the fake. The bots' own SearXNG variable stays unset: bot-capabilities.spec expects that option disabled.
export OCW_CHATGPT_API_BASE_URL="http://127.0.0.1:$FAKE_PORT/v1" OCW_CHATGPT_AUTH_BASE_URL="http://127.0.0.1:$FAKE_PORT/siwc"
export OCW_AI_MOCK_BASE_URL="http://127.0.0.1:$FAKE_PORT/v1" OCW_AI_SEARXNG_URL="http://127.0.0.1:$FAKE_PORT"
# 07.28. The fake's public pages use the normal egress guard. The TEI client uses its own loopback
# port so the entire inference endpoint stays on the platform deny list, even in tests.
export OCW_WEB_RESEARCH=on OCW_WEB_DIRECT_SOURCES=on
export OCW_WEB_TEST_ORIGINS="wikipedia=http://127.0.0.1:$FAKE_PORT/src/wikipedia,openalex=http://127.0.0.1:$FAKE_PORT/src/openalex,arxiv=http://127.0.0.1:$FAKE_PORT/src/arxiv,crossref=http://127.0.0.1:$FAKE_PORT/src/crossref,pubmed=http://127.0.0.1:$FAKE_PORT/src/pubmed,github=http://127.0.0.1:$FAKE_PORT/src/github,stackexchange=http://127.0.0.1:$FAKE_PORT/src/stackexchange,hackernews=http://127.0.0.1:$FAKE_PORT/src/hackernews,npm=http://127.0.0.1:$FAKE_PORT/src/npm,boe=http://127.0.0.1:$FAKE_PORT/src/boe,nominatim=http://127.0.0.1:$FAKE_PORT/src/nominatim,searxng=http://127.0.0.1:$FAKE_PORT/src/searxng,duckduckgo=http://127.0.0.1:$FAKE_PORT/src/duckduckgo,github_raw=http://127.0.0.1:$FAKE_PORT/src/github_raw,x_oembed=http://127.0.0.1:$FAKE_PORT/src/x_oembed,wayback=http://127.0.0.1:$FAKE_PORT/src/wayback"
export OCW_WEB_TEST_HTTP_HOSTS=127.0.0.1
if [[ ! "$FAKE_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$FAKE_PORT" -gt 65535 ]; then
  echo "e2e-isolated: invalid OCW_E2E_FAKE_PORT"; exit 1
fi
TEI_PORT="${OCW_E2E_TEI_PORT:-$((FAKE_PORT + 5))}"
if [[ ! "$TEI_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$TEI_PORT" -gt 65535 ]; then
  echo "e2e-isolated: invalid OCW_E2E_TEI_PORT"; exit 1
fi
export OCW_EMBEDDINGS_URL="http://127.0.0.1:$TEI_PORT"
export OCW_RERANKER_URL="$OCW_EMBEDDINGS_URL/reranker"
export OCW_EMBEDDINGS_MODEL=intfloat/multilingual-e5-small
export OCW_RERANKER_MODEL=cross-encoder/mmarco-mMiniLMv2-L12-H384-v1
# 07.13.1.1.5 D-10: Groq and OpenAI dictation answer from the fake (`POST /v1/audio/transcriptions`). TEST-ONLY: the
# API refuses this variable when NODE_ENV is production.
export OCW_DICTATION_API_BASE_URL="http://127.0.0.1:$FAKE_PORT/v1"
# 07.19 D-07: the HR FX sources (Airwallex live rate, ECB daily file) answer from the fake's /fx/, reached as fake-fx
# through the API's egress guard. TEST-ONLY: the API refuses these variables when NODE_ENV is production.
export OCW_HR_FX_AIRWALLEX_URL="http://fake-fx:$FAKE_PORT/fx/airwallex/liveRate"
export OCW_HR_FX_ECB_URL="http://fake-fx:$FAKE_PORT/fx/ecb/eurofxref-daily.xml"
# 07.26 D-25: connector search reads the fake MCP registry (the fake's /registry/), reached as fake-registry through
# the API's egress guard. TEST-ONLY: the API refuses an http registry URL when NODE_ENV is production.
export OCW_MCP_REGISTRY_URL="http://fake-registry:$FAKE_PORT/registry"
# The daily model check (ADR-0187) reads no public list here: tests never leave the machine.
export OCW_MODEL_CATALOG_URL="off"
# TEST-ONLY: advanced connections use the local Composio fixture.
export OCW_COMPOSIO_BASE_URL="http://fake-mcp:$FAKE_PORT/composio"
# 07.27 (D-29, D-50): a skills import from an allowed `fake-forge.test` Git URL downloads its archive from the fake's
# forge routes (Gitea shape), reached as fake-forge.test through the API's egress guard. The spec adds fake-forge.test
# to the organization's allowed Git sites itself (an allowed Git site needs two DNS labels, so not a bare `fake-forge`).
# TEST-ONLY: the API refuses it in production.
export OCW_SKILL_FORGE_TEST_ORIGINS="fake-forge.test=http://fake-forge.test:$FAKE_PORT"
# 07.24-40: the test-only routes the specs call (`POST /test/questions/:id/expire`) in this development process.
# TEST-ONLY: the API refuses this variable when NODE_ENV is production.
export OCW_TEST_ROUTES=on
if [ "$messaging" = 1 ]; then
  export OCW_EGRESS_TEST_HOSTS="$OCW_EGRESS_TEST_HOSTS,fake-messaging=127.0.0.1"
  export OCW_MESSAGING_TEST_URL="http://fake-messaging:$FAKE_PORT" OCW_MESSAGING_TELEGRAM=on OCW_JOBS_WORKER=on
  export OCW_MESSAGING_URL="" OCW_MESSAGING_TOKEN="" OCW_MESSAGING_TARIFFS=""
  export OCW_E2E_MESSAGING=1
fi
# This isolated process always uses its own loopback model. Never inherit an operator declaration or a capture directory.
export OCW_INCOGNITO_REVIEWS=""
# The flag parser has already shifted the positional parameters.
selected_specs="${args[*]-}"
if [[ "${OCW_CHMU_EVIDENCE:-}" == "1" || "$selected_specs" == *chmu-agent* ]]; then
  # Agent card checks need a separate cookie-free local viewer. Never enable public links or live delivery.
  export OCW_APP_VIEWER_ORIGIN="http://viewer.localhost:$API_PORT" OCW_APP_PUBLIC_ORIGIN="" OCW_APP_PUBLIC_ENABLED=off
  export OCW_NATIVE_APNS="" OCW_NATIVE_FCM=""
fi
if [[ "${OCW_CHMU_EVIDENCE:-}" == "1" || "$selected_specs" == *chmu-private* || "$selected_specs" == *chmu-operator* ]]; then
  unset FAKE_MODEL_CAPTURE_DIR
fi
if [[ "${OCW_CHMU_NO_PROVIDERS:-}" != "1" && "$selected_specs" != *chmu-operator* && ( "${OCW_CHMU_EVIDENCE:-}" == "1" || "$selected_specs" == *chmu-private* ) ]]; then
  # The existing loopback-only forward exposes platform fixtures on a different port from the MCP fake.
  export OCW_WHISPER_URL="http://127.0.0.1:$TEI_PORT"
  export OCW_INCOGNITO_REVIEWS="$(node -e 'process.stdout.write(JSON.stringify([{provider:"mock",endpoint:process.env.OCW_AI_MOCK_BASE_URL,modelId:"mock-1",location:"synthetic",processor:"Synthetic local engine",retention:"No provider or proxy content logging.",basis:"Isolated local test",validUntil:new Date(Date.now()+3600000).toISOString(),providerStoresContent:false,proxyStoresContent:false,tracing:false}]))')"
fi
# The AI chat specs send many turns a minute as one member; production keeps 30/min/user.
export OCW_AI_SEND_RATE_LIMIT_PER_MINUTE="${OCW_AI_SEND_RATE_LIMIT_PER_MINUTE:-600}"
# Attachments: the harness's own Garage with fixed, loopback-only test credentials (never the demo's keys).
export OCW_S3_PORT="$STORAGE_PORT" OCW_S3_ENDPOINT="http://127.0.0.1:$STORAGE_PORT" OCW_S3_PUBLIC_URL="http://127.0.0.1:$STORAGE_PORT"
export OCW_S3_BUCKET=ocw-attachments OCW_S3_REGION=garage
export GARAGE_RPC_SECRET="e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0"
export OCW_S3_ACCESS_KEY_ID="GKe2e0e2e0e2e0e2e0e2e0e2e0"
export OCW_S3_SECRET_ACCESS_KEY="e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5e2e5"
# Bot sandboxes (07.8-05/08): the API's broker is the fake sandboxd the fake server mounts at /__sandboxd, behind a fixed
# loopback-only test token. --sandbox replaces both with the real broker below. Never .env's values.
export OCW_SANDBOX_URL="http://127.0.0.1:$FAKE_PORT/__sandboxd" OCW_SANDBOX_TOKEN="$FAKE_SANDBOX_TOKEN"
# Which broker the specs run against (e2e/support/sandbox.ts): `fake` (seed, stats, down/up controls) or `real`.
export OCW_E2E_SANDBOX=fake

# ---------------------------------------------------------------- database + redis (e2e only)
# Reuse the already-running postgres/redis even when this script runs from another git worktree
# (each worktree would otherwise get its own empty compose project): adopt the compose project of the
# postgres container that publishes OCW_POSTGRES_PORT.
if [ -z "${COMPOSE_PROJECT_NAME:-}" ] && [ -z "${OCW_E2E_ENV_FILE:-}" ]; then
  pg_port="${OCW_POSTGRES_PORT:-54329}"
  for c in $(docker ps -q --filter label=com.docker.compose.service=postgres); do
    if docker port "$c" 5432 2>/dev/null | grep -q ":${pg_port}\$"; then
      COMPOSE_PROJECT_NAME="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$c")"
      export COMPOSE_PROJECT_NAME
      break
    fi
  done
fi
if [ "$slot" -gt 1 ]; then
  # Left by an interrupted run of this slot, perhaps with another checkout's credentials.
  slot_started=1
  project_compose down -v >/dev/null 2>&1 || true
fi
if [ -z "$(project_compose ps --status running -q postgres)" ] || [ -z "$(project_compose ps --status running -q redis)" ]; then
  proof_databases=$background_proof
  if [ "$artifact" -eq 1 ]; then proof_databases=1; fi
  project_compose up -d --wait --no-recreate ${pull_policy[@]+"${pull_policy[@]}"} postgres redis
fi
# Check before either reset. The operator recreates an old container in the selected project.
if [ "$(project_compose exec -T postgres psql -U postgres -d postgres -tAc "select 1 from pg_available_extensions where name = 'vector'")" != 1 ]; then
  echo "e2e-isolated: vector unavailable, recreate postgres: docker compose up -d postgres"; exit 1
fi

# A Garage left running by an interrupted earlier run of this script is ours to stop (never another project's).
if [ "$private_keys" -eq 0 ] && [ "$artifact" -eq 0 ]; then storage stop garage >/dev/null 2>&1 || true; fi
# Same for a GreenMail of an interrupted run (only the fixed name ocw-e2e-greenmail).
if [ "$mail" -eq 1 ] && [ "$private_keys" -eq 0 ]; then greenmail stop; fi
ports=("$API_PORT" "$WEB_PORT" "$FAKE_PORT" "$STORAGE_PORT")
if [ "$sandbox" -eq 1 ] || { [ "$messaging" = 1 ] && [ "${OCW_E2E_MESSAGING_BROKER:-0}" = 1 ]; }; then ports+=("$SANDBOX_PORT"); fi
if [ "$mail" -eq 1 ]; then ports+=("$IMAP_PORT" "$SMTP_PORT"); fi
for p in "${ports[@]}"; do
  if [ "$p" = "$TEI_PORT" ]; then echo "e2e-isolated: OCW_E2E_TEI_PORT collides with another service"; exit 1; fi
done
ports+=("$TEI_PORT")
for p in "${ports[@]}"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "e2e-isolated: port $p is busy (not started by this run); stop that process and retry"; exit 1
  fi
done

if [ "$keep_db" -eq 0 ]; then
  if [ "$messaging" = 1 ] || [ "$private_keys" -eq 1 ] || [ "$artifact" -eq 1 ]; then
    # Never reset a previous project. A deliberate retry may use --keep-db against this exact fixture.
    project_compose exec -T postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $E2E_DB" >/dev/null
    [ "$(project_compose exec -T redis redis-cli --raw -n "$E2E_REDIS_DB" DBSIZE)" = 0 ] || exit 1
  else
    project_compose exec -T postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
      -c "DROP DATABASE IF EXISTS $E2E_DB WITH (FORCE)" -c "CREATE DATABASE $E2E_DB" >/dev/null
    project_compose exec -T redis redis-cli -n "$E2E_REDIS_DB" FLUSHDB >/dev/null
  fi
  pnpm --filter @ocw/db exec node --import tsx src/migrate-cli.ts >"$RUN_DIR/migrate.log" 2>&1 || { tail -40 "$RUN_DIR/migrate.log"; exit 1; }
fi

# ---------------------------------------------------------------- object storage (own compose project)
# Only `-p ocw-e2e-storage` lifecycle commands: the demo project's containers are never stopped or recreated.
if [ "$keep_db" -eq 0 ] && [ "$messaging" != 1 ] && [ "$private_keys" -eq 0 ] && [ "$background_proof" -eq 0 ] && [ "$artifact" -eq 0 ]; then
  storage down -v >/dev/null 2>&1 || true
fi
storage_started=1
storage up -d ${pull_policy[@]+"${pull_policy[@]}"} garage >"$RUN_DIR/garage.log" 2>&1 || { tail -20 "$RUN_DIR/garage.log"; exit 1; }
s3_ready=0
for _ in $(seq 1 30); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' "$OCW_S3_ENDPOINT/" || true)" != "000" ]; then s3_ready=1; break; fi
  sleep 1
done
[ "$s3_ready" -eq 1 ] || { storage logs --tail 40 garage; exit 1; }
if [ "$artifact" -eq 1 ]; then
  node scripts/gate/artifact-tls.mjs --serve &
  artifact_tls_pid=$!
  for _ in $(seq 1 100); do
    [ -s "$PRIVATE_RUN_DIR/proof/ready" ] && break
    kill -0 "$artifact_tls_pid" || exit 1
    sleep 0.1
  done
  OCW_S3_ENDPOINT="$(cat "$PRIVATE_RUN_DIR/proof/ready")"
  [[ "$OCW_S3_ENDPOINT" =~ ^https://127\.0\.0\.1:[0-9]{4,5}$ ]] || exit 1
  export OCW_S3_ENDPOINT OCW_S3_PUBLIC_URL="$OCW_S3_ENDPOINT"
fi

# ---------------------------------------------------------------- web build (separate distDir)
need_build=$rebuild_web
if [ "$private_keys" -eq 1 ]; then
  web_inputs="$(node scripts/keys-e2e.mjs --web-inputs)"
  web_stamp="apps/web/$WEB_DIST/keys-inputs"
  [ "${#web_inputs}" = 64 ] || exit 1
  [ -f "$web_stamp" ] && [ "$(cat "$web_stamp")" = "$web_inputs" ] || need_build=1
fi
[ -f "apps/web/$WEB_DIST/BUILD_ID" ] || need_build=1
if [ "$need_build" -eq 0 ] && [ -n "$(find apps/web/app apps/web/components apps/web/lib apps/web/hooks packages/contracts/src packages/realtime-client/src -type f -newer "apps/web/$WEB_DIST/BUILD_ID" -print 2>/dev/null | head -1)" ]; then
  need_build=1
fi
if [ "$messaging_headless" = 0 ] && [ "$need_build" -eq 1 ] && [ "$background_proof" -eq 0 ]; then
  (cd apps/web && OCW_NEXT_DIST_DIR="$WEB_DIST" pnpm build) >"$RUN_DIR/web-build.log" 2>&1 || { tail -60 "$RUN_DIR/web-build.log"; exit 1; }
  if [ "$private_keys" -eq 1 ]; then
    [ "$web_inputs" = "$(node scripts/keys-e2e.mjs --web-inputs)" ] || exit 1
    printf '%s\n' "$web_inputs" >"$web_stamp"
  fi
fi

# ---------------------------------------------------------------- real sandboxd (--sandbox only)
broker_stage() {
  if [ "$private_keys" -eq 1 ]; then printf '%s\n' "$1" >"$RUN_DIR/sandbox-stage"; fi
}
if [ "$sandbox" -eq 1 ]; then
  broker_stage docker-version
  server_version="$(docker version --format '{{.Server.Version}}')"
  if [ "${server_version%%.*}" -lt 26 ]; then
    echo "e2e-isolated: Docker $server_version < 26 (internal networks forward DNS before 26): refusing --sandbox"; exit 1
  fi
  if [ -z "${DOCKER_SOCKET:-}" ]; then
    host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
    case "$host" in unix://*) DOCKER_SOCKET="${host#unix://}" ;; *) DOCKER_SOCKET=/var/run/docker.sock ;; esac
  fi
  if [ "$private_keys" -eq 0 ]; then sandbox_clean; fi
  broker_env=()
  private_site=()
  if [ "$private_keys" -eq 1 ] && [ "${OCW_KEYS_SIGNIN:-0}" = 1 ]; then
    broker_stage local-site
    node scripts/keys-signin-fixture.mjs
    private_site=(--network-alias signin.ocw.test -e OCW_PRIVATE_TEST_SITE=1 -v "$RUN_DIR/signin-local:/tls:ro")
  fi
  for row in "${SANDBOX_IMAGES[@]}"; do
    set -- $row
    [ -f "$1" ] || continue
    grep -q "$4" apps/sandboxd/src/main.ts || continue
    case "$4" in
      OCW_SANDBOX_SBX_IMAGE) broker_stage shell-build ;;
      OCW_SANDBOX_BRW_IMAGE) broker_stage browser-build ;;
      OCW_SANDBOX_EGRESS_IMAGE) broker_stage egress-build ;;
    esac
    image_source="$1"
    if [ "$private_keys" -eq 1 ] && [ "${OCW_KEYS_SIGNIN:-0}" = 1 ] && [ "$4" = OCW_SANDBOX_BRW_IMAGE ]; then
      image_source="$RUN_DIR/signin-browser.Dockerfile"
    fi
    echo "e2e-isolated: building $3 from $1"
    docker build -q --label "ocw.namespace=$SANDBOX_NS" -t "$3" -f "$image_source" "$2" >"$RUN_DIR/sandbox-build.log" 2>&1 ||
      { tail -40 "$RUN_DIR/sandbox-build.log"; exit 1; }
    broker_env+=("$4=$3")
  done
  if [ "$private_keys" -eq 1 ]; then
    broker_stage broker-networks
    node --import tsx scripts/keys-e2e.mjs --broker-networks
  fi
  broker_stage broker-start
  sandbox_token="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
  (env ${broker_env[@]+"${broker_env[@]}"} OCW_SANDBOX_TOKEN="$sandbox_token" OCW_SANDBOX_NAMESPACE="$SANDBOX_NS" \
    OCW_SANDBOXD_HOST=127.0.0.1 OCW_SANDBOXD_PORT="$SANDBOX_PORT" OCW_SANDBOX_RUNTIME="${OCW_SANDBOX_RUNTIME:-auto}" \
    DOCKER_SOCKET="$DOCKER_SOCKET" nohup node --import tsx apps/sandboxd/src/main.ts >"$RUN_DIR/sandboxd.log" 2>&1 &
    echo $! >"$RUN_DIR/sandboxd.pid")
  listening=0
  for _ in $(seq 1 60); do
    if grep -q '"msg":"listening"' "$RUN_DIR/sandboxd.log" 2>/dev/null; then listening=1; break; fi
    kill -0 "$(cat "$RUN_DIR/sandboxd.pid")" 2>/dev/null || break
    sleep 1
  done
  [ "$listening" -eq 1 ] || { echo "e2e-isolated: sandboxd did not start"; tail -20 "$RUN_DIR/sandboxd.log"; exit 1; }
  export OCW_SANDBOX_URL="http://127.0.0.1:$SANDBOX_PORT" OCW_SANDBOX_TOKEN="$sandbox_token"
  export OCW_E2E_SANDBOX=real OCW_E2E_SANDBOX_NAMESPACE="$SANDBOX_NS"
  # 07.8-28: the fake sites of the browser journey (infra/sandbox/test/fake-site.mjs on the pinned node base, no image
  # built): panel.fake.test, idp.fake.test and evil.fake.test on :8080, on their own internal network. Both carry
  # ocw.namespace=ocw-e2e, so the label cleanup removes them. Only the egress proxy joins that network
  # (e2e/support/sandbox.ts `useFakeSites`, as the stack smoke does): sandboxd's outbound network keeps
  # inter-container traffic off, so a site attached there would be unreachable.
  fake_site_base="node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205"
  broker_stage site-start
  if [ "$private_keys" -eq 0 ]; then
    docker network create --internal --label "ocw.namespace=$SANDBOX_NS" "$SANDBOX_NS-sites" >/dev/null
  fi
  docker run -d --name "$SANDBOX_NS-fake-site" --label "ocw.namespace=$SANDBOX_NS" --network "$SANDBOX_NS-sites" \
    ${private_site[@]+"${private_site[@]}"} --network-alias panel.fake.test --network-alias idp.fake.test --network-alias evil.fake.test \
    --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$PWD/infra/sandbox/test/fake-site.mjs:/site/fake-site.mjs:ro" "$fake_site_base" node /site/fake-site.mjs >/dev/null
  export OCW_E2E_FAKE_SITES_NET="$SANDBOX_NS-sites" OCW_E2E_FAKE_SITE="$SANDBOX_NS-fake-site"
  # The logs a full-stack sweep reads (the API's and sandboxd's), by path only.
  export OCW_E2E_RUN_DIR="$RUN_DIR"
  echo "e2e-isolated: real sandboxd on $OCW_SANDBOX_URL (namespace $SANDBOX_NS)"
fi

# ---------------------------------------------------------------- GreenMail (OCW_E2E_MAIL=1 only)
if [ "$mail" -eq 1 ]; then
  greenmail start >"$RUN_DIR/greenmail.log" 2>&1 || { cat "$RUN_DIR/greenmail.log"; exit 1; }
  cat "$RUN_DIR/greenmail.log"
fi

# ---------------------------------------------------------------- fake server + API + web
# The Local Runtime bundle the API serves (07.12): built from this checkout before the API starts, because the API keeps
# the first verified bundle until it restarts and the headless-server spec installs it.
if [ "$background_proof" -eq 0 ]; then
  pnpm --filter @ocw/local-runtime build:bundle >"$RUN_DIR/bundle.log" 2>&1 || { cat "$RUN_DIR/bundle.log"; exit 1; }
fi
# The fake's pre-registered OAuth client must redirect to this run's API (OCW_E2E_API_PORT may move it off :4290).
(PORT="$FAKE_PORT" FAKE_MODEL_HOST=127.0.0.1 FAKE_MCP_TOKEN="$OCW_E2E_FAKE_MCP_TOKEN" FAKE_SANDBOX_TOKEN="$FAKE_SANDBOX_TOKEN" FAKE_MCP_OAUTH_REDIRECTS="http://127.0.0.1:$API_PORT/api/v1/connectors/oauth/callback" \
  nohup node infra/fake-model/server.mjs >"$RUN_DIR/fake.log" 2>&1 & echo $! >"$RUN_DIR/fake.pid")
(nohup node infra/ci/tcp-forward.mjs "127.0.0.1:$TEI_PORT=127.0.0.1:$FAKE_PORT" >"$RUN_DIR/tei.log" 2>&1 & echo $! >"$RUN_DIR/tei.pid")
if [ "$private_keys" -eq 1 ] && [ "${OCW_KEYS_ISSUER:-off}" = verify ]; then
  node scripts/keys-issuer.mjs --internal-start
  export OCW_PUBLIC_API_URL="https://workspace.ocw.test:$((OCW_KEYS_BLOCK*100+98))"
  export OCW_PUBLIC_WEB_URL="$OCW_PUBLIC_API_URL"
  (
    cd apps/api
    NODE_EXTRA_CA_CERTS="$RUN_DIR/issuer-ca.crt" OCW_EGRESS_TEST_HOSTS="$OCW_EGRESS_TEST_HOSTS,issuer.ocw.test=127.0.0.1" \
      nohup node --import ../../scripts/keys-provider-env.mjs --import tsx src/main.ts >"$RUN_DIR/api.log" 2>&1 &
    echo $! >"$RUN_DIR/api.pid"
  )
elif [ "$private_keys" -eq 1 ] && [ "${OCW_KEYS_SIGNIN:-0}" = 1 ]; then
  (
    cd apps/api
    NODE_ENV=test nohup node --env-file="$RUN_DIR/signin-api.env" --import tsx src/main.ts >"$RUN_DIR/api.log" 2>&1 &
    echo $! >"$RUN_DIR/api.pid"
  )
elif [ "$artifact" -eq 1 ]; then
  (cd apps/api && NODE_EXTRA_CA_CERTS="$PRIVATE_RUN_DIR/proof/ca.pem" nohup node --import tsx "$api_entry" >"$RUN_DIR/api.log" 2>&1 & echo $! >"$RUN_DIR/api.pid")
elif [ "$packaged_folders" -eq 1 ]; then
  (cd apps/api && OCW_PUBLIC_API_URL=http://127.0.0.1:6397 nohup node --import tsx "$api_entry" >"$RUN_DIR/api.log" 2>&1 & echo $! >"$RUN_DIR/api.pid")
else
  (cd apps/api && nohup node --import tsx "$api_entry" >"$RUN_DIR/api.log" 2>&1 & echo $! >"$RUN_DIR/api.pid")
  # A spec may stop this API and start it again (e2e/support/api-process.ts); cleanup stops whatever the file names.
  if [ "$api_entry" = src/main.ts ]; then export OCW_E2E_API_PID_FILE="$RUN_DIR/api.pid"; fi
fi
if [ "$messaging_headless" = 0 ] && [ "$background_proof" -eq 0 ]; then
  (cd apps/web && OCW_NEXT_DIST_DIR="$WEB_DIST" nohup node ./node_modules/next/dist/bin/next start -p "$WEB_PORT" -H 127.0.0.1 >"$RUN_DIR/web.log" 2>&1 & echo $! >"$RUN_DIR/web.pid")
fi
ready=0
for _ in $(seq 1 90); do
  if curl -sf "$OCW_E2E_API_URL/health" >/dev/null && { [ "$messaging_headless" = 1 ] || [ "$background_proof" -eq 1 ] || curl -sf -o /dev/null "$OCW_E2E_BASE_URL/login"; } \
    && curl -sf -o /dev/null "$OCW_E2E_FAKE_URL/v1/models" && curl -sf -o /dev/null "$OCW_EMBEDDINGS_URL/v1/models"; then ready=1; break; fi
  sleep 2
done
if [ "$ready" -ne 1 ] && [ "$messaging" = 1 ]; then
  echo "e2e-isolated: messaging fixture startup failed"
  exit 1
fi
if [ "$private_keys" -eq 1 ] && [ "${OCW_KEYS_ISSUER:-off}" = verify ]; then
  export OCW_E2E_BASE_URL="$OCW_PUBLIC_WEB_URL"
fi
[ "$ready" -eq 1 ] || { tail -40 "$RUN_DIR/api.log"; tail -40 "$RUN_DIR/web.log"; tail -20 "$RUN_DIR/fake.log"; tail -20 "$RUN_DIR/tei.log"; exit 1; }

# ---------------------------------------------------------------- run
status=0
if [ "$artifact" -eq 1 ]; then
  node scripts/gate/artifact-tls.mjs --web ${args[@]+"${args[@]}"} || status=$?
elif [ -n "$cmd" ]; then
  bash -c "$cmd" || status=$?
else
  pnpm e2e ${args[@]+"${args[@]}"} || status=$?
fi
exit "$status"
