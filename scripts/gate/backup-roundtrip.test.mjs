// Offline checks of the real dispatcher and its protected Compose adapter.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { artifactBackupCommand, artifactBackupRunner } from "./backup-roundtrip.mjs";
import { artifactImageTag, GATE_COMPOSE_FILE, gateContext } from "./lib.mjs";

test("only protected backup and restore lifecycle calls change, preserving streams and statuses", () => {
  const calls = [];
  const result = { status: 19, stdout: "synthetic" };
  const run = artifactBackupRunner((argv, options) => {
    calls.push({ argv, options });
    return result;
  });
  const streams = { stdin: 7, stdout: 8, capture: true, env: { PGPASSWORD: "synthetic" } };
  for (const [args, expected] of [
    [
      ["run", "--rm", "migrate"],
      ["run", "--pull", "never", "--rm", "migrate"],
    ],
    [
      ["up", "-d", "--wait"],
      ["up", "--no-build", "--pull", "never", "-d", "--wait"],
    ],
    [
      ["exec", "-T", "postgres", "pg_dump"],
      ["exec", "-T", "postgres", "pg_dump"],
    ],
    [
      ["stop", "web", "api"],
      ["stop", "web", "api"],
    ],
  ]) {
    assert.equal(run(args, streams), result);
    const call = calls.pop();
    assert.deepEqual(call.argv, expected);
    assert.equal(call.options, streams);
  }
  for (const args of [
    ["up", "--build"],
    ["run", "--pull=always", "api"],
  ])
    assert.throws(() => run(args));
  assert.equal(calls.length, 0);
});

test("the private CLI keeps only its two commands and invokes the real restore verifier before Docker", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ocw-backup-control-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const envFile = join(tmp, "fixture.env");
  const artifactSource = "a".repeat(64);
  const image = artifactImageTag(artifactSource, "local123");
  const configuration = [
    "COMPOSE_PROJECT_NAME=ocw-gate-local123",
    `OCW_IMAGE_TAG=${image}`,
    `COMPOSE_FILE=${GATE_COMPOSE_FILE}`,
    "OCW_WEB_PORT=3400",
    "OCW_API_PORT=3401",
    "OCW_POSTGRES_PORT=3402",
    "OCW_REDIS_PORT=3403",
    "OCW_S3_PORT=3404",
    "OCW_PUBLISH_ADDRESS=127.0.0.1",
    "OCW_MODEL_PROVIDER=mock",
  ].join("\n");
  writeFileSync(envFile, configuration, { mode: 0o600 });
  const ctx = gateContext(envFile);
  artifactBackupCommand(ctx, tmp);
  assert.deepEqual(readdirSync(tmp), ["fixture.env"]);
  ctx.artifactSource = artifactSource;
  const command = artifactBackupCommand(ctx, tmp);
  const dir = join(tmp, "commands");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir).sort(), ["backup.mjs", "restore.mjs"]);
  for (const file of readdirSync(dir)) {
    assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
    const source = readFileSync(join(dir, file), "utf8");
    assert.ok(!source.includes(tmp) && !source.includes(image));
  }
  assert.throws(() => artifactBackupCommand(ctx, tmp));
  const args = ["restore", join(tmp, "b1"), "--yes", "--env-file", envFile];
  // No manifest exists. The actual operator CLI must refuse before any container work.
  const refused = command(args);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /ocw restore: .*has no manifest\.json/u);
  for (const invalid of [
    [...args, "--help"],
    ["setup"],
    ["restore", join(tmp, "b2"), ...args.slice(2)],
    ["restore", ...args.slice(1, -1), "foreign.env"],
  ]) {
    assert.throws(() => command(invalid));
  }
  writeFileSync(envFile, configuration.replace("ocw-gate-local123", "ocw-gate-other"));
  const changed = command(args);
  assert.equal(changed.status, 1);
  assert.equal(changed.stderr, "Private backup command refused\n");
});
