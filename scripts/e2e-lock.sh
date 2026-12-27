#!/usr/bin/env bash
# Locks of scripts/e2e-isolated.sh (sourced, never run). A run holds two:
#   1. its checkout: the web build (.next-e2e), the runtime bundle and Playwright's output live there, one run at a time;
#   2. its stack: the database, the ports and the storage it resets. Runs on different stacks never wait for each other.
# Which stack a run uses:
#   dedicated  its own setup file, compose project, Postgres port and API port → a lock named after that project;
#   slot       an ordinary spec run → the first free one of OCW_E2E_SLOTS stacks (default 4). Slot 1 is the shared
#              default stack, slots 2 and up are disposable compose projects on their own port block;
#   machine    everything else (real sandboxd, mail, protected proofs, --cmd or --keep-db on the default stack) uses fixed
#              names, so it keeps the machine lock, which is also slot 1's.
# Bash 3.2 (macOS): no associative arrays, no {fd}> redirections.

E2E_LOCK_DIR="${E2E_LOCK_DIR:-/tmp}"
E2E_LOCKS_HELD=()

# try_lock <path> <fd>: takes the lock now or returns 1. Never waits.
try_lock() {
  local path="$1" fd="$2" holder
  if command -v flock >/dev/null 2>&1; then
    eval "exec $fd>\"\$path\""
    if ! flock -n "$fd"; then eval "exec $fd>&-"; return 1; fi
  elif command -v shlock >/dev/null 2>&1; then
    shlock -f "$path" -p $$ || return 1
    E2E_LOCKS_HELD+=("$path")
  else
    if ! mkdir "$path.d" 2>/dev/null; then
      holder="$(cat "$path.d/pid" 2>/dev/null || true)"
      if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$path.d"; fi
      return 1
    fi
    echo $$ >"$path.d/pid"
    E2E_LOCKS_HELD+=("$path.d")
  fi
}

# flock's locks end with the process; the other two leave a file (or a folder) of ours to remove.
release_lock() {
  local held
  for held in ${E2E_LOCKS_HELD[@]+"${E2E_LOCKS_HELD[@]}"}; do rm -rf "$held"; done
  E2E_LOCKS_HELD=()
}

wait_lock() {
  local said=0
  until try_lock "$1" "$2"; do
    if [ "$said" = 0 ]; then echo "e2e-isolated: waiting for $1 ($3)"; said=1; fi
    sleep 3
  done
}

# A setup value from the environment, else from the setup file. The file is read as text, never executed here.
setup_value() {
  local value="${!1-}"
  if [ -z "$value" ] && [ -f "${2:-}" ]; then
    value="$(sed -n "s/^$1=//p" "$2" | tail -1 | tr -d "\"'")"
  fi
  printf '%s' "$value"
}

# dedicated_stack <setup file>: prints the project when the run shares nothing with the default stack, else returns 1.
dedicated_stack() {
  local project pg api storage
  [ -n "${OCW_E2E_ENV_FILE:-}" ] || return 1
  project="$(setup_value COMPOSE_PROJECT_NAME "$1")"
  pg="$(setup_value OCW_POSTGRES_PORT "$1")"
  api="$(setup_value OCW_E2E_API_PORT "")"
  storage="${OCW_E2E_STORAGE_PROJECT:-$project-e2e-storage}"
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || return 1
  [[ "$project" != ocw-e2e-slot-* && "$storage" != ocw-e2e-storage && "$storage" != ocw-e2e-slot-* ]] || return 1
  [ -n "$pg" ] && [ "$pg" != 54329 ] && [ -n "$api" ] && [ "$api" != 4290 ] || return 1
  printf '%s' "$project"
}

# claim_slot <count>: takes the first free slot and prints nothing; the number is in E2E_SLOT.
claim_slot() {
  local count="$1" n path said=0
  while :; do
    n=1
    while [ "$n" -le "$count" ]; do
      path="$E2E_LOCK_DIR/ocw-e2e.lock"
      if [ "$n" -gt 1 ]; then path="$E2E_LOCK_DIR/ocw-e2e.slot-$n.lock"; fi
      if try_lock "$path" 9; then E2E_SLOT="$n"; return 0; fi
      n=$((n + 1))
    done
    if [ "$said" = 0 ]; then echo "e2e-isolated: all $count stacks are in use, waiting (OCW_E2E_SLOTS)"; said=1; fi
    sleep 3
  done
}

# moved_url <url> <port>: the same address on another loopback port.
moved_url() {
  OCW_LOCAL_ADDRESS="$1" node -e 'const u=new URL(process.env.OCW_LOCAL_ADDRESS); u.hostname="127.0.0.1"; u.port=process.argv[1]; process.stdout.write(u.toString())' "$2"
}
