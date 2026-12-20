#!/usr/bin/env bash
# Run on a fresh, disposable stack with:
#   bash scripts/e2e-isolated.sh --cmd "bash scripts/headless-server-proof.sh"
# The controller issues one aggregate result after cleanup. Exit 78 means the
# installed CLI refused setup because there is no protected signer. This is
# an outstanding platform qualification, never a successful rehearsal.
# PD-19: no enrollment, daemon or service manager runs in this guest.
# No registry is contacted for the SDK. install.sh's `npm ci` meets an offline fake npm
# (first on PATH for that one command only) that checks the lockfile install.sh wrote (in sync, exact pins with an
# integrity), requires --omit=optional --ignore-scripts and copies those exact package versions from this checkout's
# lockfile install (each copied file by file, nested node_modules excluded). The real npm is never run (npm_config_registry also points at a closed loopback port).
# Nothing from the host is mounted: no HOME, node_modules or .env; the container downloads only from the isolated API
# and the Debian mirrors (apt). The container is removed on exit, whatever happens.
set +x
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null || { echo 'Headless proof failed at stage 1.'; exit 1; }

# The same pinned image scripts/e2e-isolated.sh and scripts/runtime-update-proof.sh use (Node 24.22.1, Debian bookworm,
# user `node` uid 1000). It has neither curl nor wget: the proof installs curl, as a server admin would (D-11).
IMAGE="node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205"
NAME="ocw-headless-proof-$$"
HOME_IN=/home/node
umask 077
stage=1
container_id=""
worker=""
WORK=""
WORK_ID=""
unavailable=0

owned_root() {
  node -e '
    const fs = require("node:fs");
    const root = process.argv[1];
    const stat = fs.lstatSync(root, {bigint:true});
    if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) ||
        fs.realpathSync(root) !== root) process.exit(1);
    process.stdout.write(stat.dev + ":" + stat.ino);
  ' "$1"
}

check_evidence() {
  node --input-type=module -e '
    import { headlessEvidenceValid } from "./e2e/support/headless-profile.ts";
    if (!headlessEvidenceValid(process.env, process.argv[1])) process.exit(1);
  ' "$1"
}

# Each child's diagnostics stay private, including failures during setup and
# teardown. A missing marker cannot turn a failed test into a qualification.
finish() {
  local rc=$? clean=1
  trap - EXIT
  trap 'rc=1' INT TERM HUP
  set +e
  if [[ -n "$worker" ]]; then
    rc=1
    kill -TERM "$worker" 2>/dev/null
    for _ in 1 2 3 4 5; do
      kill -0 "$worker" 2>/dev/null || break
      sleep 0.2
    done
    kill -KILL "$worker" 2>/dev/null
    wait "$worker" 2>/dev/null
  fi
  if [[ -n "$container_id" ]]; then
    if [[ "$container_id" =~ ^[a-f0-9]{64}$ && "$(docker inspect -f '{{.Id}}' "$NAME")" == "$container_id" ]]; then
      docker rm -f "$container_id" >/dev/null || clean=0
    else
      clean=0
    fi
  fi
  if [[ -n "$WORK" ]]; then
    [[ "$WORK" == */ocw-headless-proof.?????? && -n "$WORK_ID" && "$(owned_root "$WORK")" == "$WORK_ID" ]] &&
      rm -rf -- "$WORK" && [[ ! -e "$WORK" && ! -L "$WORK" ]] || clean=0
  fi
  if [[ "$clean" != 1 ]]; then
    echo 'Headless proof cleanup incomplete.' >&3
    exit 1
  fi
  if [[ "$rc" == 0 && "$stage" == 7 && "$unavailable" == 1 ]]; then
    echo 'Headless proof blocked. Protected service identity unavailable.' >&3
    exit 78
  fi
  printf 'Headless proof failed at stage %d.\n' "$stage" >&3
  exit 1
}
exec 3>&1
exec >/dev/null 2>&1
trap finish EXIT
trap 'exit 1' INT TERM HUP
fail() { exit 1; }
step() { :; }
as_root() { docker exec -u root "$NAME" "$@"; }
as_node() { docker exec -u node -e "HOME=$HOME_IN" -w "$HOME_IN" "$NAME" "$@"; }
command -v docker >/dev/null || fail "docker is required"
docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
command -v node >/dev/null || fail "node is required"
[[ "${OCW_E2E_API_URL:-}" =~ ^http://127\.0\.0\.1:([1-9][0-9]{3,4})$ &&
   "${OCW_E2E_BASE_URL:-}" =~ ^http://127\.0\.0\.1:([1-9][0-9]{3,4})$ &&
   "$OCW_E2E_API_URL" != "$OCW_E2E_BASE_URL" && -n "${OCW_SETUP_TOKEN:-}" ]] || fail
API_PORT=${OCW_E2E_API_URL##*:}
SERVER="$OCW_E2E_API_URL"
curl -sf -o /dev/null "$OCW_E2E_API_URL/health" || fail "the isolated API does not answer on $OCW_E2E_API_URL"
if [[ -n "$(docker ps -aq --filter "name=^/$NAME\$")" ]]; then fail "$NAME already exists"; fi
docker image inspect "$IMAGE" >/dev/null
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ocw-headless-proof.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"
WORK_ID="$(owned_root "$WORK")"
stage=2
# ---------------------------------------------------------------- the bundle the API serves
# The API caches the first verified bundle it reads until it restarts: build it before anything asks for it, then
# check the API serves exactly this build.
step "build the runtime bundle the isolated API serves"
# Use the reviewed service set, including the Linux helpers on a Mac host.
node apps/local-runtime/scripts/build-bundle.mjs \
  --require-checkout-matrix --checkout-matrix apps/local-runtime/native/checkout/service-inputs.json
BUILT_SHA="$(node -p 'require("./apps/local-runtime/dist/manifest.json").sha256')"
SERVED_SHA="$(curl -sf "$OCW_E2E_API_URL/api/v1/runtime/version" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).sha256))')" ||
  fail "GET /api/v1/runtime/version failed"
[[ "$BUILT_SHA" =~ ^[a-f0-9]{64}$ && "$SERVED_SHA" == "$BUILT_SHA" ]] ||
  fail "the API serves ${SERVED_SHA:0:12}, not this build (${BUILT_SHA:0:12}): it read an older bundle; restart the stack"
echo "   served ${SERVED_SHA:0:12}"

# The offline fake npm and the exact package versions it may copy (see the header).
mkdir -p "$WORK/proof/bin" "$WORK/proof/npm-packages"
# shellcheck disable=SC2016 # JavaScript template literals, not shell expansions; the values come in as arguments.
node -e '
const fs = require("node:fs");
const path = require("node:path");
const [manifestPath, from, to] = process.argv.slice(1);
const { external } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
for (const { name, version } of external) {
  const src = fs.realpathSync(path.join(from, name));
  const got = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version;
  if (got !== version) throw new Error(`${name}: this checkout has ${got}, the manifest pins ${version}`);
  fs.cpSync(src, path.join(to, name), {
    recursive: true,
    dereference: true,
    filter: (p) => path.basename(p) !== "node_modules",
  });
  console.log(`   offline package ${name}@${version}`);
}
' apps/local-runtime/dist/manifest.json apps/local-runtime/node_modules "$WORK/proof/npm-packages"
cat >"$WORK/proof/bin/npm" <<'FAKE_NPM'
#!/usr/local/bin/node
// Proof-only fake npm (scripts/headless-server-proof.sh, PD-19): offline, never a registry. It accepts only what
// install.sh runs (`ci --prefix <dir> … --omit=optional --ignore-scripts`, from the package.json and npm-shrinkwrap.json
// install.sh wrote in <dir>), checks what `npm ci` checks before installing (a v3 lockfile in sync with package.json,
// every pin in it at its exact version with an integrity) and copies those exact package versions from
// /opt/ocw-proof/npm-packages into <dir>/node_modules.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const die = () => process.exit(1);
if (args.length !== 7 || args[0] !== "ci" || args[1] !== "--prefix" ||
    !path.isAbsolute(args[2]) ||
    args.slice(3).join(" ") !== "--no-audit --no-fund --omit=optional --ignore-scripts") die();
const prefix = args[2];
const read = (f) => JSON.parse(fs.readFileSync(path.join(prefix, f), "utf8"));
const deps = read("package.json").dependencies ?? {};
const lock = read("npm-shrinkwrap.json");
if (lock.lockfileVersion !== 3 || JSON.stringify(lock.packages[""]?.dependencies) !== JSON.stringify(deps))
  die();
const pins = Object.entries(deps);
if (pins.length === 0) die();
for (const [name, version] of pins) {
  const entry = lock.packages[`node_modules/${name}`];
  if (entry?.version !== version || !/^sha512-/.test(entry.integrity ?? "")) die();
  const src = path.join("/opt/ocw-proof/npm-packages", name);
  const got = fs.existsSync(src) ? JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version : null;
  if (got !== version) die();
  fs.cpSync(src, path.join(prefix, "node_modules", name), { recursive: true });
}
fs.writeFileSync("/tmp/ocw-proof-npm", "1\n", {flag:"wx", mode:0o600});
FAKE_NPM

stage=3
# ---------------------------------------------------------------- a clean Linux server
step "container $NAME from the pinned image"
container_id="$(docker run --pull never -d --init --name "$NAME" --add-host host.docker.internal:host-gateway \
  "$IMAGE" sleep infinity)"
[[ "$container_id" =~ ^[a-f0-9]{64}$ ]] || fail
step "as root: apt-get install curl git ca-certificates (D-11)"
as_root sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null &&
  apt-get install -y --no-install-recommends curl git ca-certificates >/dev/null' || fail "apt-get failed"
docker cp "$WORK/proof/." "$NAME:/opt/ocw-proof/" >/dev/null
as_root sh -c 'chown -R root:root /opt/ocw-proof && chmod -R a+rX,go-w /opt/ocw-proof && chmod 755 /opt/ocw-proof/bin/npm'

# This guest's loopback forwarder serves only installer reads. Count and refuse
# every other request (including pairings and enroll) before it can reach the
# workspace. Never retain a body, header, code or request target.
stage=4
docker exec -d -u node "$NAME" node -e '
  const port = Number(process.argv[1]);
  const http = require("node:http");
  let attempts = 0;
  let observing = false;
  const server = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/_ocw-proof-count") {
      observing = true;
      response.end(String(attempts) + "\n");
      return;
    }
    if (observing || request.method !== "GET" ||
        !["/health", "/api/v1/runtime/install.sh", "/api/v1/runtime/bundle"].includes(request.url)) {
      attempts++;
      request.resume();
      response.writeHead(403).end();
      return;
    }
    const upstream = http.get({
      hostname:"host.docker.internal", port, path:request.url, headers:{host:request.headers.host},
    }, reply => {
      response.writeHead(reply.statusCode, reply.headers);
      reply.on("error", () => response.destroy());
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
  });
  server.on("clientError", (_, socket) => { attempts++; socket.destroy(); });
  server.listen(port, "127.0.0.1");
' "$API_PORT"

step "the isolated API from the container ($SERVER)"
reach=""
for _ in 1 2 3 4 5; do
  reach="$(as_node curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$SERVER/health" || true)"
  [[ "$reach" == "200" ]] && break
  sleep 2
done
[[ "$reach" == "200" ]] ||
  fail

SH_TARGET="$(as_node readlink -f /bin/sh)"
[[ "$SH_TARGET" == */dash ]] || fail "/bin/sh is $SH_TARGET, not dash"
[[ "$(as_node id -un)" == node && "$(as_node id -u)" == 1000 ]] || fail

as_node sh -c 'set -e; mkdir -p ~/work/repo; cd ~/work/repo; git init -q -b main
  printf "# repo\n\nThe headless server proof'"'"'s repository.\n" >README.md
  git add README.md; git -c user.email=proof@ocw.test -c user.name=Proof commit -qm init'


stage=5
# ---------------------------------------------------------------- install.sh, exactly as Settings › Devices shows it
step "as node, under dash: curl $SERVER/api/v1/runtime/install.sh | sh"
docker exec -u node -e "HOME=$HOME_IN" -w "$HOME_IN" \
  -e PATH=/opt/ocw-proof/bin:/usr/local/bin:/usr/bin:/bin -e npm_config_registry=http://127.0.0.1:9/ \
  -e "SERVER=$SERVER" "$NAME" \
  sh -c 'set -e; curl -fsS "$SERVER/api/v1/runtime/install.sh" -o "$HOME/installer.sh"
    OCW_SERVER_URL="$SERVER" sh "$HOME/installer.sh"
    rm -f "$HOME/installer.sh"'
stage=51
as_node test -x "$HOME_IN/.local/bin/ocw-runtime"
as_node node -e 'if (!require("node:fs").readFileSync("/tmp/ocw-proof-npm").equals(Buffer.from("1\n"))) process.exit(1)'
stage=52
as_node node -e '
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const home = process.env.HOME;
  const digest = name => {
    const file = home+"/.ocw/runtime/current/"+name;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) process.exit(1);
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  };
  const helper = JSON.parse(process.argv[5]).find(h => h.platform === "linux" && h.arch === process.arch);
  const install = require(home+"/.ocw/runtime/install.json");
  const sdk = require(home+"/.ocw/runtime/current/node_modules/@anthropic-ai/claude-agent-sdk/package.json");
  if(install.sha256 !== process.argv[1] || install.serverUrl !== process.argv[2] ||
      sdk.version !== process.argv[3] || digest("ocw-runtime.mjs") !== process.argv[1] ||
      digest("npm-shrinkwrap.json") !== process.argv[4] || !helper ||
      digest("ocw-checkout") !== helper.sha256) process.exit(1);
' "$BUILT_SHA" "$SERVER" "$(node -p 'require("./apps/local-runtime/dist/manifest.json").external.find(p=>p.name==="@anthropic-ai/claude-agent-sdk").version')" \
  "$(node -p 'require("./apps/local-runtime/dist/manifest.json").externalLockSha256')" \
  "$(node -p 'JSON.stringify(require("./apps/local-runtime/dist/manifest.json").checkoutHelpers)')"

# No positive journey runs on this profile. Both the test and its reporter must
# finish cleanly, and only the controller can issue the result after cleanup.
stage=6
export PROOF_CONTAINER="$NAME" OCW_HEADLESS_ROOT="$WORK" OCW_KEYS_PRIVATE=1 PLAYWRIGHT_NO_COPY_PROMPT=1
unset DEBUG PWDEBUG NODE_DEBUG PW_TEST_REPORTER PLAYWRIGHT_LAST_RUN_OUTPUT_FILE
unset OCW_E2E_SCREENSHOT_DIR OCW_E2E_SCREENSHOT_SPECS OCW_KEYS_EVIDENCE
check_evidence before || fail
pnpm exec playwright test -c e2e/playwright.proof.config.ts --project headless 3>&- &
worker=$!
stage=7
deadline=$((SECONDS + 240))
while kill -0 "$worker" 2>/dev/null; do
  (( SECONDS < deadline )) || fail
  sleep 0.1
done
result=0
wait "$worker" || result=$?
worker=""
[[ "$result" == 0 ]] || fail
check_evidence after || fail
unavailable=1
