#!/bin/sh
# Private Linux guest entry point. The read-only guest image and the dedicated
# service account must already exist. Never prepare system prerequisites here.
set -eu
umask 077
test "$#" -eq 0
test "$(uname -s)" = Linux
test "$(id -u)" = 1000
test "$(id -g)" = 1000
test "$HOME" = /run/ocw
test -d /run/ocw
test ! -e /run/ocw/installed
test ! -e /run/ocw/.ocw
test -d /suite/repo/apps/local-runtime
test -d /deps/node_modules
test -x /suite/esbuild-linux-arm64
grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status
grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status
grep -Eq '^0::/ocw[.]service$' /proc/self/cgroup
grep -Eq ' /suite ext2 ro(,| )' /proc/mounts
grep -Eq ' /deps ext2 ro(,| )' /proc/mounts
grep -Eq ' /run tmpfs rw(,| )' /proc/mounts
grep -Eq '^[[:xdigit:]]{40}$' /suite/base.sha
cd /suite/repo/apps/local-runtime
export ESBUILD_BINARY_PATH=/suite/esbuild-linux-arm64 GOMAXPROCS=2
id
uname -sm
grep -E '^(CapEff|NoNewPrivs)' /proc/self/status
node --version
mkdir /run/ocw/installed
node --input-type=module - <<'NODE'
import { cpSync } from "node:fs";
import assert from "node:assert/strict";
assert.match(process.versions.node, /^24\./);
assert.equal(process.arch, "arm64");
cpSync("/deps/node_modules", "/run/ocw/installed/node_modules", {
  recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
  filter: src => !src.includes("/@ocw"),
});
NODE
node scripts/build-bundle.mjs --out /run/ocw/installed --commit "$(cat /suite/base.sha)"
# Build the test supervisor adapter separately, outside the issued runtime.
node --input-type=module - <<'NODE'
import { build } from "esbuild";
await build({
  stdin: {
    contents: 'export {fixtureAuthority, spawnFixtureRuntime, observeSetup} from "../../e2e/support/headless-server.ts";',
    resolveDir:process.cwd()
  },
  platform:"node",
  target:"node24",
  format:"esm",
  bundle:true,
  outfile:"/run/ocw/fixture.mjs",
  logLevel:"error"
});
NODE
cd /run/ocw/installed
node --input-type=module - <<'NODE'
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
assert.equal(manifest.sha256, hash("ocw-runtime.mjs"));
assert.equal(manifest.folderHelpers.length, 1);
const [native] = manifest.folderHelpers;
assert.equal(native.sha256, hash("ocw-folders"));
assert.equal(native.arch, process.arch);
assert.equal(native.platform, process.platform);
assert.equal(native.protocol, 1);
for (const file of ["ocw-runtime.mjs", "ocw-folders"]) {
  const stat = lstatSync(file);
  assert.ok(stat.isFile());
  assert.equal(stat.nlink, 1);
  assert.equal(stat.uid, process.getuid());
}
assert.equal(lstatSync("ocw-folders").mode & 0o7777, 0o555);
assert.equal(realpathSync("node_modules"), process.cwd() + "/node_modules");
console.log("OCW-FIXTURE-BUNDLE " + manifest.sha256 + " " + native.sha256);
NODE
node ocw-runtime.mjs browser-agent --check
cd /run/ocw
export OCW_HOME=/run/ocw/.ocw OCW_RUNTIME_HOST=service OCW_FOLDER_SERVICE=1 OCW_RUNTIME_UPDATES=off OCW_ISOLATED_SERVER=1
exec node /suite/supervisor.mjs
