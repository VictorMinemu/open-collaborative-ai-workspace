// Real shallow Git clones, real backup/restore verifier, simulated Compose and PostgreSQL.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { main } from "./promote.mjs";

const root = mkdtempSync(path.join(tmpdir(), "ocw-promote-"));
after(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const env =
  "COMPOSE_PROJECT_NAME=prod\nOCW_IMAGE_TAG=v0.7.4\nOCW_S3_ACCESS_KEY_ID=id\nOCW_S3_SECRET_ACCESS_KEY=private-value\n";
const paths = {
  postgres: ["/var/lib/postgresql"],
  garage: ["/var/lib/garage/meta", "/var/lib/garage/data"],
  openclaw: ["/home/node/.openclaw"],
};
const serviceOrder = [...Object.keys(paths), "api", "web"];
const ids = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
function fixture(options = {}) {
  const base = mkdtempSync(path.join(root, "case-"));
  const origin = path.join(base, "origin");
  const prod = path.join(base, "prod");
  const stage = path.join(base, "stage");
  git(base, "init", "-b", "main", origin);
  mkdirSync(path.join(origin, "packages/db/drizzle/old"), { recursive: true });
  writeFileSync(path.join(origin, "packages/db/drizzle/old/migration.sql"), "-- old");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "old");
  git(origin, "tag", "v0.7.4");
  git(base, "clone", "--depth=1", "--branch", "v0.7.4", `file://${origin}`, prod);
  writeFileSync(path.join(prod, ".env"), env);
  writeFileSync(path.join(prod, "compose.override.yaml"), "# production");
  git(origin, "switch", "-c", "staging");
  mkdirSync(path.join(origin, "apps/local-runtime"), { recursive: true });
  writeFileSync(path.join(origin, "apps/local-runtime/package.json"), '{"version":"0.7.5"}');
  git(origin, "add", ".");
  git(origin, "commit", "-m", "next");
  git(base, "clone", "--depth=1", "--branch", "staging", `file://${origin}`, stage);
  writeFileSync(path.join(stage, ".env"), "COMPOSE_PROJECT_NAME=stage\nOCW_IMAGE_TAG=staging\n");
  writeFileSync(
    path.join(stage, ".git/ocw-staging-deployed"),
    [git(stage, "rev-parse", "HEAD"), ...ids].join("\n"),
  );
  git(origin, "switch", "main");
  git(origin, "merge", "--no-ff", "staging", "-m", "merge");
  if (options.drift) {
    writeFileSync(path.join(origin, "extra"), "different");
    git(origin, "add", ".");
    git(origin, "commit", "-m", "different");
  }
  if (!options.unpublished) git(origin, "tag", "-a", "v0.7.5", "-m", "release");
  const calls = [];
  const logs = [];
  const mounts = new Map();
  let stopped = false;
  let migrated = false;
  const runner =
    (file) =>
    (args, opts = {}) => {
      const stageCall = path.basename(path.dirname(file)) === "stage";
      const name = stageCall ? "stage" : "prod";
      const tag = readFileSync(file, "utf8").match(/OCW_IMAGE_TAG=(.+)/)[1];
      const cmd = args.join(" ");
      if (stageCall) assert.ok(["ps", "config"].includes(args[0]), cmd);
      if (!["ps", "config", "exec"].includes(args[0])) calls.push(cmd);
      if (options.fail && cmd.includes(options.fail)) return { status: 1 };
      let stdout = "";
      if (args[0] === "config") {
        const services = {};
        const volumes = {};
        for (const service of ["api", "web", "openclaw", "migrate"])
          services[service] = { image: `ocw-${service === "migrate" ? "api" : service}:${tag}` };
        for (const [service, targets] of Object.entries(paths)) {
          const id = (stageCall ? "a" : "b").repeat(60) + serviceOrder.indexOf(service);
          const mountsForId = [];
          services[service] ??= {};
          services[service].volumes = targets.map((target, i) => {
            const source = `${service}${i}`;
            const project = options.shared ? "same" : options.remap && tag === "v0.7.5" ? "other" : name;
            volumes[source] = { name: `${project}_${source}` };
            mountsForId.push({ Name: volumes[source].name, Destination: target });
            return { type: "volume", target, source };
          });
          mounts.set(id, { dir: path.dirname(file), image: services[service].image, mounts: mountsForId });
        }
        for (const service of ["api", "web"]) {
          const id = (stageCall ? "a" : "b").repeat(60) + serviceOrder.indexOf(service);
          mounts.set(id, {
            dir: options.wrongDir ? root : path.dirname(file),
            image: options.wrongImage ? "wrong" : services[service].image,
          });
        }
        stdout = JSON.stringify({ name, services, volumes });
      }
      if (args[0] === "ps") {
        stdout =
          args[1] === "-q"
            ? args.length > 3
              ? ids.join("\n")
              : (stageCall ? "a" : "b").repeat(60) + serviceOrder.indexOf(args[2])
            : `postgres\ngarage\n${stopped ? "" : "api\nweb\nopenclaw"}`;
      }
      if (args[0] === "stop") stopped = true;
      if (args[0] === "start") stopped = false;
      if (args.includes("psql")) {
        if (cmd.includes("|| hash"))
          stdout = options.schema ? "unknown" : `old:${createHash("sha256").update("-- old").digest("hex")}`;
        else if (cmd.includes("__drizzle_migrations")) stdout = "old\n";
        else if (cmd.includes("org_secret")) stdout = options.omitted ? "t" : "f";
        else if (cmd.includes("to_regclass"))
          stdout = cmd.includes("connector_accounts") && !migrated ? "f" : "t";
        else stdout = migrated && options.loss ? "0|1|3" : "1|1|3";
      }
      if (args.includes("pg_dump")) writeSync(opts.stdout, "PGDMP");
      if (args.includes("tar")) writeSync(opts.stdout, "archive");
      if (args.includes("export")) {
        const dir = args[args.indexOf("-v") + 1].split(":")[0];
        writeFileSync(path.join(dir, "objects.json"), options.corrupt ? '[{"file":"invalid"}]' : "[]");
      }
      if (args.at(-1) === "migrate") {
        assert.ok(stopped);
        migrated = true;
      }
      if (cmd === "up -d --no-build --wait") {
        assert.ok(stopped && migrated);
        stopped = false;
      }
      return { status: 0, stdout };
    };
  const deps = {
    stage,
    log: (s) => logs.push(s),
    runner,
    inspect: (id) => mounts.get(id),
    busy: () => options.busy || false,
    setup: () => 0,
  };
  const run = (...args) => main(["v0.7.5", "--prod", prod, ...args], deps);
  return { run, prod, stage, logs, calls };
}

it("rejects raw branches and prereleases before looking at either install", async () => {
  for (const value of ["main", "staging", "v0.7.5-staging.19", "v0.7.5 extra"])
    await assert.rejects(main([value, "--apply"]), /From staging/);
});
it("default check resolves a merge and annotated release tag without changing production", async () => {
  const { run, prod, calls } = fixture();
  assert.equal(await run(), 0);
  assert.deepEqual(calls, []);
  assert.equal(git(prod, "tag"), "v0.7.4");
  assert.equal(existsSync(path.join(prod, "backups")), false);
});
it("keeps writers stopped through the verified snapshot, build, migration and comparison", async () => {
  const { run, prod, calls, logs } = fixture();
  assert.equal(await run("--apply"), 0);
  assert.equal(git(prod, "describe", "--tags", "--exact-match"), "v0.7.5");
  assert.equal(readFileSync(path.join(prod, ".env"), "utf8"), env.replace("v0.7.4", "v0.7.5"));
  const backups = path.join(prod, "backups");
  const point = path.join(backups, readdirSync(backups)[0]);
  assert.equal(readFileSync(path.join(point, "config/.env"), "utf8"), env);
  assert.equal(statSync(path.join(point, "config/.env")).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(point, "config/compose.override.yaml"), "utf8"), "# production");
  assert.equal(existsSync(path.join(point, "data/manifest.json")), true);
  assert.doesNotMatch(logs.join("\n"), /private-value/);
  assert.equal(calls[0], "stop api web openclaw");
  assert.deepEqual(calls.slice(-4), [
    "build",
    "up -d --no-build --wait postgres",
    "run --rm --no-deps -T migrate",
    "up -d --no-build --wait",
  ]);
  assert.ok(!calls.some((c) => /^(start|down)|restore/.test(c)));
});
for (const [reason, pattern] of [
  ["drift", /tree differs/],
  ["unpublished", /published/],
  ["shared", /share storage/],
  ["busy", /busy/],
  ["schema", /migration history differ/],
  ["wrongDir", /another checkout/],
  ["wrongImage", /image differs/],
]) {
  it(`refuses ${reason} before stopping anything`, async () => {
    const { run, calls } = fixture({ [reason]: true });
    await assert.rejects(run("--apply"), pattern);
    assert.deepEqual(calls, []);
  });
}
it("refuses a stale staging receipt and a concurrent promotion", async () => {
  const { run, prod, stage, calls } = fixture();
  writeFileSync(path.join(stage, ".git/ocw-staging-deployed"), "old");
  await assert.rejects(run("--apply"), /Redeploy/);
  mkdirSync(path.join(prod, ".git/ocw-promoting"));
  await assert.rejects(run("--apply"), /EEXIST/);
  assert.deepEqual(calls, []);
});
for (const [reason, options, pattern] of [
  ["archive", { corrupt: true }, /invalid entry/],
  ["dump", { fail: "pg_restore" }, /read database archive failed/],
  ["omitted account", { omitted: true }, /Legacy connector rows/],
  ["build", { fail: "build" }, /build failed/],
  ["remap", { remap: true }, /changes production storage/],
]) {
  it(`reopens the old release on ${reason} failure before migration`, async () => {
    const { run, prod, calls } = fixture(options);
    await assert.rejects(run("--apply"), pattern);
    assert.equal(git(prod, "describe", "--tags", "--exact-match"), "v0.7.4");
    assert.equal(readFileSync(path.join(prod, ".env"), "utf8"), env);
    assert.equal(calls.at(-1), "start api web openclaw");
    assert.ok(!calls.some((c) => c.startsWith("up")));
  });
}
for (const [options, pattern] of [
  [{ fail: "-T migrate" }, /migrate failed/],
  [{ loss: true }, /inventory changed/],
  [{ fail: "up -d --no-build --wait" }, /start database failed/],
]) {
  it(`never restores or starts old services after database changes: ${pattern.source}`, async () => {
    const { run, prod, calls, logs } = fixture(options);
    await assert.rejects(run("--apply"), pattern);
    assert.equal(git(prod, "describe", "--tags", "--exact-match"), "v0.7.5");
    assert.match(logs.join("\n"), /No automatic restore/);
    assert.ok(
      !calls.some((c) => c.startsWith("start") || c.includes("restore") || c === "up -d --no-build --wait"),
    );
  });
}

it("staging deployment refuses a production shell override before fetching or building", () => {
  const result = spawnSync("bash", ["scripts/staging-deploy.sh", "--dir", root], {
    env: { ...process.env, COMPOSE_PROJECT_NAME: "prod" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unset COMPOSE_PROJECT_NAME/);
});
