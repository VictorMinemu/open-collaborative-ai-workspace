#!/usr/bin/env bash
# Real-cell proof of the Phase 3.1 owner's done-criterion: a real OpenClaw cell next to the isolated e2e stack installs
# the official DuckDuckGo plugin from the REAL ClawHub through the admin's pinned approval. A personal bot uses the
# workspace search and MCP tools. Both calls are audited. Search also works after uninstall. The isolated stack
# supplies deterministic model, web and MCP fixtures.
#
# Then Stop (Phase 07.23, D-09; run in the phase gate, plan 36): Sam (the proof person) posts "[[slow]] Count slowly" in
# his personal bot's DM, waits for the turn row (read-only), lets the real OpenClaw run start streaming from the fake
# model (`[[slow]]`: 40 deltas over 4 s), and stops it through `POST /api/v1/agent-turns/<eventId>/stop`. Within 10 s
# the cell log must show the plugin aborting exactly that run on the stop frame and the run ending stopped (OpenClaw's
# own `aborted_by_user` line is printed when the image logs it); after the 10 s no bot message of that event id may be
# stored, the turn row must be stopped, and audit.tsv must hold `agent.turn.stop`.
#
# Step s (07.33-32; needs a and b, PROOF_GREP=' (a|b|s)\. ') proves a join, one turn, one usage sum
# and a late steer. A full proof skips s on a cell without steer. The verdict lives in
# .planning/phases/07.33-chat-ergonomics/07.33-32-SUMMARY.md.
#   PROOF_PREFIX=ocw-proof-0733 isolates the containers, volumes, network and build tags from other trees.
# Step m (07.24-05, the D-24 spike; needs only a and b, so `PROOF_GREP=' (a|b|m)\. '` runs it on its own): one DM
# session of Sam's bot switches model through OpenClaw's `sessions.patch`, called by the plugin's own
# `createSessionModelPatcher` inside the cell (docker exec into $CELL only, as its user `node`, with the gateway token
# read from the cell's secret file there, never from a command line). `[[echo-model]]` turns prove the serving model
# before and after the patch; a model outside the bot's allowlist is refused by OpenClaw. The step ends by resetting
# the session to the default model. Its verdict is recorded in .planning/phases/07.24-approvals-notices/07.24-05-SUMMARY.md.
# Step m2 (07.24-26; needs a and b, `PROOF_GREP=' (a|b|m|m2)\. '`): an automation saved on a second catalog model runs
# on it through the plugin itself (fresh snapshot, allowlist, `sessions.patch` before the turn); its verdict is recorded
# in .planning/phases/07.24-approvals-notices/07.24-26-SUMMARY.md.
#
#   OCW_BUNDLED_PLUGINS=none OCW_E2E_API_HOST=0.0.0.0 OCW_E2E_CLAWHUB_URL=https://clawhub.ai \
#     OCW_MOCK_MODEL_BASE_URL=http://fake-model:18999/v1 PROOF_BUILD=1 \
#     bash scripts/e2e-isolated.sh --cmd "bash scripts/cell-proof.sh"
#
# CI runs it on demand (.github/workflows/cell-proof.yml, PR label `cell-proof`). It creates ONLY containers, a network
# and a volume named ocw-proof-*, all removed by the EXIT trap, and reads the ocw_e2e database read-only.
#   PROOF_BUILD=1          build ocw-openclaw:local and ocw-fake-model:local from this tree first (else they must exist)
#   PROOF_OUT=<dir>        where audit.tsv and cell.log are written (default: a temp dir)
#   PROOF_SUBNET           proof network subnet (default 10.231.79.0/24)
#   PROOF_CELL_MEMORY      optional hard memory cap for the cell (e.g. 2g)
#   PROOF_STEER_SETTLE_MS  Step s delay for the slow stream before steering (default 1000)
#   PROOF_STOP_SETTLE_MS   Stop step: wait after the turn row appears before stopping, so the run is streaming
#                          (default 1500; the slow stream lasts about 4 s)
#   PROOF_GREP             optional Playwright --grep over the proof steps (default: every step). The Stop step needs
#                          only a and b plus one earlier DM turn (c0), so `PROOF_GREP=' (a|b|c0)\. '` proves Stop on its
#                          own when the real ClawHub no longer offers the pinned plugin version (07.23-36)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

P="${PROOF_PREFIX:-ocw-proof}"
[[ "$P" =~ ^ocw-proof(-[a-z0-9-]+)?$ ]] || { echo "Invalid proof project prefix" >&2; exit 1; }
IMAGES="${PROOF_PREFIX:-ocw}"
CELL_IMAGE="${IMAGES}-openclaw:local"
MODEL_IMAGE="${IMAGES}-fake-model:local"
NET="${P}-net"
VOL="${P}-state"
CELL="${P}-openclaw"
MODEL="${P}-model"
MCP_TOKEN=proof-mcp-token
OUT="${PROOF_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/ocw-proof-out.XXXXXX")}"
mkdir -p "$OUT"
SECRETS="$(mktemp -d "${TMPDIR:-/tmp}/ocw-proof.XXXXXX")"
chmod 711 "$SECRETS"

fail() { echo "cell-proof: $*" >&2; exit 1; }

# ---------------------------------------------------------------- preconditions
command -v docker >/dev/null || fail "docker is required"
[[ -n "${OCW_E2E_API_URL:-}" ]] || fail "OCW_E2E_API_URL is not set: run through scripts/e2e-isolated.sh --cmd"
API_PORT="$(node -e 'console.log(new URL(process.argv[1]).port)' "$OCW_E2E_API_URL")"
[[ -n "${OCW_CELL_TOKEN:-}" ]] || fail "OCW_CELL_TOKEN is not set (.env)"
[[ "${OCW_BUNDLED_PLUGINS:-}" == "none" ]] ||
  fail "OCW_BUNDLED_PLUGINS must be 'none': web search must come from the marketplace install to be attributable to it"
case "${OCW_CLAWHUB_URL:-}" in
  https://*) ;;
  *) fail "OCW_CLAWHUB_URL is '${OCW_CLAWHUB_URL:-}': the proof needs the real ClawHub (OCW_E2E_CLAWHUB_URL=https://clawhub.ai)" ;;
esac
case "${MIGRATE_SUPERUSER_URL:-}" in
  */ocw_e2e | */ocw_e2e\?*) ;;
  *) fail "MIGRATE_SUPERUSER_URL does not target ocw_e2e (run through scripts/e2e-isolated.sh)" ;;
esac
case "${OCW_MOCK_MODEL_BASE_URL:-http://fake-model:18999/v1}" in
  http://fake-model:18999/*) ;;
  *) fail "OCW_MOCK_MODEL_BASE_URL must be http://fake-model:18999/v1 (the proof's fake model container)" ;;
esac
for name in "$CELL" "$MODEL"; do
  if docker ps -a --format '{{.Names}}' | grep -qx "$name"; then fail "$name already exists (another proof running?)"; fi
done

if [[ "${PROOF_BUILD:-0}" == "1" ]]; then
  echo "== build $CELL_IMAGE and $MODEL_IMAGE from this tree"
  docker build -q -f infra/openclaw/Dockerfile -t "$CELL_IMAGE" . >/dev/null
  docker build -q -f infra/fake-model/Dockerfile -t "$MODEL_IMAGE" . >/dev/null
fi
for image in "$CELL_IMAGE" "$MODEL_IMAGE"; do
  docker image inspect "$image" >/dev/null 2>&1 || fail "image $image is missing (PROOF_BUILD=1 builds it)"
done
FREE_KB="$(docker run --rm --entrypoint df "$MODEL_IMAGE" -Pk / | awk 'NR==2 {print $4}')"
[[ "${FREE_KB:-0}" -ge 1048576 ]] || fail "less than 1 GB free on the Docker VM (${FREE_KB:-?} KB): not starting a cell"

cleanup() {
  local status=$?
  set +e
  if [[ $status -ne 0 ]]; then
    echo "== FAILURE DIAGNOSTICS (exit $status): docker logs $CELL (last 120 lines)" >&2
    docker logs "$CELL" 2>&1 | tail -120 >&2
  fi
  docker logs "$CELL" >"$OUT/cell-full.log" 2>&1
  tail -400 "$OUT/cell-full.log" >"$OUT/cell.log" 2>/dev/null
  rm -f "$OUT/cell-full.log"
  docker logs "$MODEL" 2>&1 | tail -100 >"$OUT/fake-model.log"
  docker rm -f "$CELL" "$MODEL" >/dev/null 2>&1
  docker volume rm "$VOL" >/dev/null 2>&1
  docker network rm "$NET" >/dev/null 2>&1
  rm -rf "$SECRETS"
  echo "cell-proof: outputs in $OUT"
  exit "$status"
}
trap cleanup EXIT

umask 022
printf '%s' "$OCW_CELL_TOKEN" >"$SECRETS/cell_token"
# Step m calls the cell's loopback gateway from `docker exec`: a known operator token (random per run) read from this
# file inside the cell, the same token the entrypoint gives the gateway (OPENCLAW_GATEWAY_TOKEN_FILE).
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' >"$SECRETS/gateway_token"

# ---------------------------------------------------------------- network (with egress), fake model + MCP, cell
echo "== network $NET (egress allowed: real ClawHub and the approved install are part of the proof)"
docker network create --subnet "${PROOF_SUBNET:-10.231.79.0/24}" "$NET" >/dev/null
OOM=(--oom-score-adj 1000)

docker run -d --name "$MODEL" "${OOM[@]}" --network "$NET" --network-alias fake-model \
  --add-host host.docker.internal:host-gateway -e FAKE_MCP_TOKEN="$MCP_TOKEN" "$MODEL_IMAGE" >/dev/null
for _ in $(seq 1 30); do
  docker exec "$MODEL" node -e "fetch('http://127.0.0.1:18999/v1/models').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" \
    2>/dev/null && break
  sleep 1
done

echo "== the isolated API must be reachable from the proof network (host.docker.internal:$API_PORT)"
reach=""
for _ in $(seq 1 5); do
  reach="$(docker exec "$MODEL" node -e "fetch('http://host.docker.internal:$API_PORT/health').then(async (r) => console.log(r.status, await r.text())).catch((e) => console.log('unreachable', e.cause?.code ?? e.message))")"
  [[ "$reach" == 200* ]] && break
  sleep 2
done
echo "   $reach"
if [[ "$reach" != 200* ]]; then
  fail "the cell cannot reach the API on host.docker.internal:$API_PORT; start the stack with OCW_E2E_API_HOST=0.0.0.0 (disposable hosts only)"
fi

# The API answers the cell 503 setup_required until the workspace exists: run the first-run setup first.
echo "== first-run setup of the isolated workspace (Playwright project setup)"
pnpm exec playwright test -c e2e/playwright.proof.config.ts --project setup

echo "== real OpenClaw cell $CELL (OCW_BUNDLED_PLUGINS=none, ClawHub $OCW_CLAWHUB_URL)"
CELL_LIMIT=()
[[ -n "${PROOF_CELL_MEMORY:-}" ]] && CELL_LIMIT=(--memory "$PROOF_CELL_MEMORY")
docker run -d --name "$CELL" "${OOM[@]}" ${CELL_LIMIT[@]+"${CELL_LIMIT[@]}"} --network "$NET" \
  --add-host host.docker.internal:host-gateway \
  -v "$VOL:/home/node/.openclaw" \
  -v "$SECRETS/cell_token:/run/secrets/ocw_cell_token:ro" \
  -v "$SECRETS/gateway_token:/run/secrets/ocw_gateway_token:ro" \
  -e OCW_API_URL="http://host.docker.internal:$API_PORT" \
  -e OCW_CELL_TOKEN_FILE=/run/secrets/ocw_cell_token \
  -e OPENCLAW_GATEWAY_TOKEN_FILE=/run/secrets/ocw_gateway_token \
  -e OCW_BUNDLED_PLUGINS=none \
  -e OCW_CLAWHUB_URL="$OCW_CLAWHUB_URL" \
  -e NODE_OPTIONS=--max-old-space-size=512 \
  "$CELL_IMAGE" >/dev/null

echo "== waiting for the cell's agent channel"
connected=0
for _ in $(seq 1 150); do
  logs="$(docker logs "$CELL" 2>&1)"
  if grep -q "agent channel connected" <<<"$logs"; then connected=1; break; fi
  [[ "$(docker inspect -f '{{.State.Running}}' "$CELL")" == "true" ]] || fail "the cell exited"
  sleep 2
done
[[ "$connected" == "1" ]] || fail "the cell did not connect within 300 s"
grep -E "base config rendered|agent channel connected" <<<"$logs" | sed 's/^/   /'

# ---------------------------------------------------------------- the proof (Playwright, real browser)
status=0
started="$(date +%s)"
PROOF_STEER_SETTLE_MS="${PROOF_STEER_SETTLE_MS:-1000}" \
OCW_PROOF_DB_URL="$MIGRATE_SUPERUSER_URL" OCW_PROOF_MCP_URL="http://fake-model:18999/mcp" OCW_PROOF_CELL="$CELL" \
  OCW_PROOF_MCP_TOKEN="$MCP_TOKEN" pnpm exec playwright test -c e2e/playwright.proof.config.ts --project proof --no-deps \
  ${PROOF_GREP:+--grep "$PROOF_GREP"} || status=$?
echo "== proof run: exit $status in $(($(date +%s) - started)) s"

# ---------------------------------------------------------------- Stop a running OpenClaw turn (07.23, D-09)
# Sam's own API session (the proof person, the turn's starter); the database only read. Prints `<eventId> <agentId>`.
stop_event=""
stop_agent=""
if [[ $status -eq 0 ]]; then
  echo "== Stop: Sam stops his bot's running [[slow]] turn through the API"
  stopped_line="$(cd packages/db && OCW_PROOF_DB_URL="$MIGRATE_SUPERUSER_URL" \
    PROOF_STOP_SETTLE_MS="${PROOF_STOP_SETTLE_MS:-1500}" node --input-type=module -e '
import pg from "pg";
const api = process.env.OCW_E2E_API_URL.replace(/\/+$/, "");
const origin = process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (m) => { console.error(`cell-proof stop: ${m}`); process.exit(1); };
const signIn = await fetch(`${api}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "content-type": "application/json", origin },
  body: JSON.stringify({ email: "sam@ocw.test", password: "sam-e2e-password-123" }),
});
if (!signIn.ok) die(`Sam could not sign in (HTTP ${signIn.status})`);
const cookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const as = (path, init = {}) => fetch(`${api}${path}`, { ...init, headers: { ...init.headers, cookie, origin } });
const me = (await (await as("/api/v1/me")).json()).user.id;
const { agents } = await (await as("/api/v1/agents")).json();
const bot = agents.find((a) => a.scope === "personal" && a.ownerUserId === me);
if (!bot) die("Sam has no personal bot (the proof did not create it)");
const db = new pg.Client({ connectionString: process.env.OCW_PROOF_DB_URL });
await db.connect();
try {
  const dm = (await db.query(
    `select conversation_id from app.agent_turns where agent_id = $1 and conversation_kind = $2
      order by created_at desc limit 1`, [bot.id, "dm"])).rows[0]?.conversation_id;
  if (!dm) die("no earlier turn of Sam'"'"'s bot in its DM");
  const posted = await as(`/api/v1/conversations/${dm}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "[[slow]] Count slowly" }),
  });
  if (!posted.ok) die(`posting in the DM failed (HTTP ${posted.status})`);
  const messageId = (await posted.json()).id;
  let eventId = null;
  for (let i = 0; i < 150 && !eventId; i++) {
    eventId = (await db.query(`select event_id from app.agent_turns where message_id = $1 and agent_id = $2`,
      [messageId, bot.id])).rows[0]?.event_id ?? null;
    if (!eventId) await sleep(200);
  }
  if (!eventId) die("the slow message was not delivered to the bot within 30 s");
  // The turn row exists at delivery; give the cell time to start the OpenClaw run and the fake model its slow stream.
  await sleep(Number(process.env.PROOF_STOP_SETTLE_MS));
  const stop = await as(`/api/v1/agent-turns/${eventId}/stop`, { method: "POST" });
  const answer = await stop.text();
  if (stop.status === 409) die(`the turn had already ended (${answer}): lower PROOF_STOP_SETTLE_MS`);
  if (!stop.ok) die(`stop answered HTTP ${stop.status} ${answer}`);
  const body = JSON.parse(answer);
  if (body.stopped !== true || body.alreadyStopped !== false) die(`unexpected stop answer ${answer}`);
  console.error(`   stopped turn ${eventId} of bot ${bot.id}: ${answer}`);
  console.log(`${eventId} ${bot.id}`);
} finally {
  await db.end();
}
')" || status=$?
  read -r stop_event stop_agent <<<"${stopped_line:-}" || true
  [[ $status -eq 0 && -n "$stop_event" ]] || { echo "cell-proof: the Stop step could not stop a running turn"; status=1; }
fi
if [[ $status -eq 0 ]]; then
  # Within 10 s: the plugin aborted exactly that OpenClaw run on the stop frame, and the run ended as stopped.
  aborted=0
  for _ in $(seq 1 20); do
    cell_log="$(docker logs "$CELL" 2>&1)"
    if grep -q "stopping turn $stop_event of bot $stop_agent" <<<"$cell_log" &&
      grep -q "$stop_event: stopped" <<<"$cell_log"; then
      aborted=1
      break
    fi
    sleep 0.5
  done
  grep -E "stopping turn $stop_event|$stop_event: stopped|aborted_by_user|user_abort|aborted by user" <<<"$cell_log" |
    tail -10 | sed 's/^/   /' || true
  [[ "$aborted" == "1" ]] || { echo "cell-proof: the cell log shows no abort of turn $stop_event within 10 s"; status=1; }
  # After the slow stream would have finished: no post of that turn landed, and the turn row is stopped.
  sleep 10
  (cd packages/db && OCW_PROOF_DB_URL="$MIGRATE_SUPERUSER_URL" STOP_EVENT="$stop_event" node --input-type=module -e '
import pg from "pg";
const db = new pg.Client({ connectionString: process.env.OCW_PROOF_DB_URL });
await db.connect();
const ev = process.env.STOP_EVENT;
const posts = (await db.query(`select count(*)::int as n from app.messages where turn_event_id = $1`, [ev])).rows[0].n;
const turn = (await db.query(`select stopped_at is not null as stopped, done_at is not null as done
  from app.agent_turns where event_id = $1`, [ev])).rows[0];
await db.end();
console.log(`   turn ${ev}: ${posts} bot message(s), stopped=${turn?.stopped}, done=${turn?.done}`);
process.exit(posts === 0 && turn?.stopped === true ? 0 : 1);
') || { echo "cell-proof: a post of the stopped turn landed, or the turn is not stopped"; status=1; }
fi

# ---------------------------------------------------------------- audit rows (read-only) and the cell log
echo "== audit rows (app.audit_events: bot.tool_call*, web.search, plugin.*, agent.turn.stop, agent.turn.steer)"
(cd packages/db && OCW_PROOF_DB_URL="$MIGRATE_SUPERUSER_URL" node --input-type=module -e '
import pg from "pg";
const c = new pg.Client({ connectionString: process.env.OCW_PROOF_DB_URL });
await c.connect();
const { rows } = await c.query(`select occurred_at::text as at, action, coalesce(metadata->>$$tool$$, $$$$) as tool,
  coalesce(metadata->>$$target$$, $$$$) as target, result, coalesce(metadata->>$$status$$, metadata->>$$outcome$$, $$$$) as status,
  coalesce(metadata->>$$provider$$, metadata->$$providers$$->0->>$$provider$$, $$$$) as provider,
  coalesce(metadata->>$$resultCount$$, metadata->>$$count$$, $$$$) as count
  from app.audit_events where action like $$bot.tool_call%$$ or action like $$plugin.%$$
    or action in ($$web.search$$, $$agent.turn.stop$$, $$agent.turn.steer$$) order by occurred_at, id`);
await c.end();
const lines = rows.map((r) => [r.at, r.action, r.tool, r.target, r.result, r.status, r.provider, r.count].join("\t"));
console.log(["at\taction\ttool\ttarget\tresult\tstatus\tprovider\tresultCount", ...lines].join("\n"));
') | tee "$OUT/audit.tsv" | sed 's/^/   /'
# row <action> <tool regex> <target regex> <result>: is there such an audit row?
row() { awk -F'\t' -v a="$1" -v t="$2" -v g="$3" -v r="$4" '$2 == a && $3 ~ t && $4 ~ g && $5 == r { f = 1 } END { exit !f }' "$OUT/audit.tsv"; }
if [[ $status -eq 0 && -n "${PROOF_GREP:-}" ]]; then
  echo "   PROOF_GREP='$PROOF_GREP': only the selected steps ran; the web, MCP and plugin audit rows are not asserted"
elif [[ $status -eq 0 ]]; then
  row bot.tool_call '^ocw_web_search$' '^$' success ||
    { echo "cell-proof: no successful bot.tool_call row for ocw_web_search"; status=1; }
  row web.search '^$' '^$' success ||
    { echo "cell-proof: no successful web.search row"; status=1; }
  row bot.tool_call '^m[0-9a-f]+__echo$' '^m[0-9a-f]+$' success ||
    { echo "cell-proof: no successful bot.tool_call row for the MCP echo tool"; status=1; }
  for a in plugin.install_requested plugin.installed plugin.uninstall_requested plugin.uninstalled; do
    row "$a" '' '' success || { echo "cell-proof: no successful $a audit row"; status=1; }
  done
fi
if [[ $status -eq 0 ]]; then
  row agent.turn.stop '' '' success || { echo "cell-proof: no agent.turn.stop audit row for the Stop step"; status=1; }
fi
echo "== cell log (last 50 lines)"
docker logs "$CELL" 2>&1 | tail -50 | sed 's/^/   /'
exit "$status"
