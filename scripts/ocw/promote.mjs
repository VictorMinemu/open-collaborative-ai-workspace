#!/usr/bin/env node
// Check or promote a tested staging release to the production install on this host.
//   node scripts/ocw.mjs promote vX.Y.Z [--prod /opt/ocw] [--apply] [--legacy-tested]
// Run from staging after publishing the stable tag on main. Without --apply, only check.
// --legacy-tested confirms the 0.6.8 device and rollback checks in docs/self-hosting/staging.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  asMigrator,
  main as backup,
  CELL_STATE,
  composeRunner,
  DB_DUMP,
  lockDown,
  must,
  OBJECTS_INDEX,
  OPENBAO_STATE,
  runningServices,
  SEAL_KEY,
  vaultEnabled,
  WRITERS,
} from "./backup.mjs";
import {
  defaultProjectName,
  parseArgs,
  REPO_ROOT,
  readEnv,
  setKeys,
  usageError,
  writePrivate,
} from "./env-file.mjs";
import { localMigrations, verifyBackup } from "./restore.mjs";
import { checkoutRelease, compareReleases, gitRunner, runNewOcw, workZoneBusy } from "./upgrade.mjs";

const stable = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const help =
  "From staging: node scripts/ocw.mjs promote vX.Y.Z [--prod /opt/ocw] [--apply] [--legacy-tested]";
const mounts = [
  ["postgres", "/var/lib/postgresql"],
  ["garage", "/var/lib/garage/meta"],
  ["garage", "/var/lib/garage/data"],
  ["openclaw", "/home/node/.openclaw"],
];
const check = (ok, reason) => {
  if (!ok) throw new Error(reason);
};

function install(dir, deps) {
  const file = path.join(dir, ".env");
  check(lstatSync(file).isFile(), "Expected a regular .env file");
  const { values, text } = readEnv(file);
  const project = values.get("COMPOSE_PROJECT_NAME") || defaultProjectName(dir);
  const run = (deps.runner ?? composeRunner)(file, { projectDir: dir });
  const git = gitRunner(dir);
  const read = (...args) => {
    const result = git(args);
    check(result.status === 0, `git ${args[0]} failed for ${project}`);
    return result.stdout;
  };
  check(read("rev-parse", "--show-toplevel") === dir, "Expected an install at a Git root");
  check(!read("status", "--porcelain", "--untracked-files=no"), `Tracked changes in ${project}`);
  const head = read("rev-parse", "HEAD");
  const gitDir = read("rev-parse", "--absolute-git-dir");
  return { file, values, text, project, dir, git, read, run, head, gitDir, tag: values.get("OCW_IMAGE_TAG") };
}

function capture(run, args, opts) {
  return must(run, args[0], args, { capture: true, ...opts }).stdout.trim();
}

// Never print rendered Compose config (it contains credentials). Compare the
// effective volume names to the actual running mounts, including overrides.
function inspect(id) {
  const format =
    '[{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},{{json .Config.Image}},{{json .Mounts}}]';
  const result = spawnSync("docker", ["inspect", "--format", format, id], { encoding: "utf8" });
  check(result.status === 0, "Cannot inspect live storage");
  const [dir, image, mounts] = JSON.parse(result.stdout);
  return { dir, image, mounts };
}

function storage(install, tag, live) {
  const { run, project, values } = install;
  const config = JSON.parse(capture(run, ["config", "--format", "json"]));
  check(config.name === project, "Unexpected Compose project");
  const containers = new Map();
  function running(service) {
    if (!containers.has(service)) {
      const id = capture(run, ["ps", "-q", service]);
      check(/^[a-f0-9]{12,64}$/.test(id), `Expected one running ${service} container`);
      const container = live(id);
      check(
        container.dir && realpathSync(container.dir) === install.dir,
        `Live ${service} belongs to another checkout`,
      );
      containers.set(service, container);
    }
    return containers.get(service);
  }
  for (const service of WRITERS) {
    if (live)
      check(
        running(service).image === config.services[service]?.image,
        `Live ${service} image differs from Compose`,
      );
    check(config.services[service]?.image === `ocw-${service}:${tag}`, `Unexpected ${service} image`);
  }
  check(config.services.migrate?.image === config.services.api.image, "Migration image differs from API");
  const required = vaultEnabled(values) ? [...mounts, ["openbao", "/openbao/file"]] : mounts;
  return required.map(([service, target]) => {
    const mount = config.services[service]?.volumes?.find((v) => v.target === target);
    const volume = config.volumes?.[mount?.source];
    const name = volume?.name;
    check(mount?.type === "volume" && name && !volume.driver_opts, `Expected a named volume for ${service}`);
    if (live) {
      check(
        running(service).mounts.some((m) => m.Destination === target && m.Name === name),
        `Live ${service} storage differs from Compose`,
      );
    }
    return name;
  });
}

function release(stage, prod, tag) {
  const receipt = path.join(stage.gitDir, "ocw-staging-deployed");
  const ids = capture(stage.run, ["ps", "-q", ...WRITERS])
    .split("\n")
    .sort();
  check(
    ids.length === WRITERS.length &&
      existsSync(receipt) &&
      readFileSync(receipt, "utf8").trim() === [stage.head, ...ids].join("\n"),
    "Redeploy with scripts/staging-deploy.sh and test staging first",
  );
  check(
    `v${JSON.parse(readFileSync(path.join(stage.dir, "apps/local-runtime/package.json"), "utf8")).version}` ===
      tag,
    "Staging runtime version differs from target",
  );
  const ref = `refs/tags/${tag}`;
  const refs = new Map(
    prod
      .read("ls-remote", "origin", "refs/heads/main", ref, `${ref}^{}`)
      .split("\n")
      .map((line) => line.split("\t").reverse()),
  );
  const sha = refs.get(`${ref}^{}`) ?? refs.get(ref);
  check(sha && sha === refs.get("refs/heads/main"), "Stable tag must be published at origin/main");
  // A merge commit may have a different SHA. Fetch its objects
  // into staging if needed. Never fetch into production during a check.
  if (stage.git(["cat-file", "-e", `${sha}^{tree}`]).status !== 0) {
    stage.read("fetch", "--no-write-fetch-head", "--no-tags", "origin", ref);
  }
  check(
    stage.read("rev-parse", `${sha}^{tree}`) === stage.read("rev-parse", "HEAD^{tree}"),
    "Stable release tree differs from tested staging",
  );
  return sha;
}

function query(prod, sql) {
  return capture(prod.run, asMigrator("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql]), {
    env: { PGPASSWORD: prod.values.get("OCW_DB_MIGRATOR_PASSWORD") },
  });
}

// The API checks these hashes at boot. Catch a different schema before
// stopping writers or allowing a release to run any migration.
function checkSchema(prod, targetDir) {
  const current = localMigrations(prod.dir);
  const target = new Set(localMigrations(targetDir));
  const applied = new Set(
    query(prod, "select name || ':' || hash from drizzle.__drizzle_migrations").split("\n"),
  );
  check(current.length > 0 && current.length === applied.size, "Unexpected production migration history");
  for (const name of current) {
    check(target.has(name), "Release is missing a production migration");
    const sql = readFileSync(path.join(targetDir, "packages/db/drizzle", name, "migration.sql"));
    const hash = createHash("sha256").update(sql).digest("hex");
    check(applied.has(`${name}:${hash}`), "Production and release migration history differ");
  }
  return target.size - current.length;
}

// Only aggregates leave PostgreSQL. Check the old three tables against
// their replacement before the API can start accepting new writes.
function inventory(prod) {
  const tables = [
    'auth."user"',
    "auth.organization",
    "app.org_members",
    "app.agents",
    "app.conversations",
    "app.messages",
    "app.attachments",
    "app.devices",
    "app.projects",
    "app.work_sessions",
    "app.work_prompts",
    "app.secrets",
  ];
  const unified = query(prod, "select to_regclass('app.connector_accounts') is not null") === "t";
  const sources = (
    unified
      ? ["connector_accounts"]
      : ["connector_connections", "connector_org_connections", "connector_bot_connections"]
  ).filter((t) => query(prod, `select to_regclass('app.${t}') is not null`) === "t");
  check(sources.length > 0, "Missing production connector tables");
  if (!unified) {
    // The backfill deliberately skips stale connections on org_secret
    // servers. Refuse them before the old tables can be dropped.
    const legacy = sources.map((t) => `select organization_id, server_id from app.${t}`).join(" union all ");
    check(
      query(
        prod,
        `select exists (select 1 from (${legacy}) c left join app.mcp_servers s
      on s.organization_id=c.organization_id and s.id=c.server_id
      where s.id is null or s.auth_mode='org_secret')`,
      ) === "f",
      "Legacy connector rows need review before migration",
    );
  }
  const accounts = sources.map((t) => `select id, secret_id from app.${t}`).join(" union all ");
  const counts = tables.map((t) => `(select count(*) from ${t})`);
  const result = query(
    prod,
    `select ${counts.join(",")}, (select count(*) from (${accounts}) c),
    (select coalesce(bit_xor(hashtextextended(id::text || coalesce(secret_id::text,''),0)),0) from (${accounts}) c)`,
  );
  check(/^\d+(\|\d+)+\|-?\d+$/.test(result), "Could not verify database inventory");
  return result;
}

function saveConfig(prod, dir) {
  for (const name of [
    ".env",
    "compose.override.yaml",
    "compose.override.yml",
    "docker-compose.override.yml",
    "docker-compose.override.yaml",
    "secrets",
  ]) {
    const source = path.join(prod.dir, name);
    if (existsSync(source))
      cpSync(source, path.join(dir, name), {
        recursive: true,
        filter: (file) => {
          const stat = lstatSync(file);
          check(
            stat.isFile() || stat.isDirectory(),
            "Back up linked or special configuration files separately",
          );
          return true;
        },
      });
  }
  lockDown(dir);
}

async function apply(prod, tag, sha, volumes, deps, log) {
  const { read, git, dir, run, file, head, values } = prod;
  const ref = `refs/tags/${tag}`;
  const depth = read("rev-parse", "--is-shallow-repository") === "true" ? ["--depth", "1"] : [];
  read("fetch", "--no-tags", ...depth, "origin", `${ref}:${ref}`);
  check(read("rev-parse", `${ref}^{commit}`) === sha, "Release moved during preflight");
  const root = path.join(dir, "backups");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  check(lstatSync(root).isDirectory(), "Expected a local backups directory");
  const point = mkdtempSync(path.join(root, `pre-${tag}-`));
  const out = path.join(point, "data");
  saveConfig(prod, path.join(point, "config"));
  log(`Recovery point: ${point} (previous commit ${head}, image ${prod.tag})`);
  let changed = false;
  let migrating = false;
  try {
    must(run, "stop writers", ["stop", ...WRITERS]);
    const stopped = () =>
      check(!runningServices(run).some((s) => WRITERS.includes(s)), "A writer is still running");
    stopped();
    check(!(deps.busy ?? workZoneBusy)(file, dir), "Work Zone became busy");
    const before = inventory(prod);
    const migrations = localMigrations(dir);
    check(
      (await backup(["--consistent", "--out", out, "--env-file", file], {
        projectDir: dir,
        runner: run,
        log,
      })) === 0,
      "Backup failed",
    );
    const manifest = await verifyBackup(out, { migrations });
    const required = [
      DB_DUMP,
      OBJECTS_INDEX,
      CELL_STATE,
      ...(vaultEnabled(values) ? [OPENBAO_STATE, SEAL_KEY] : []),
    ];
    check(
      manifest.consistent &&
        required.every((name) => manifest.files[name] && statSync(path.join(out, name)).size > 0) &&
        migrations.length === manifest.migrations.length,
      "Incomplete production backup or schema mismatch",
    );
    const stdin = openSync(path.join(out, DB_DUMP), "r");
    try {
      must(run, "read database archive", ["exec", "-T", "postgres", "pg_restore", "--file=/dev/null"], {
        stdin,
      });
    } finally {
      closeSync(stdin);
    }
    stopped();
    check(
      read("rev-parse", "HEAD") === head && readFileSync(file, "utf8") === prod.text,
      "Production changed during backup",
    );
    check(checkoutRelease(git, sha).status === 0, "Release checkout failed");
    changed = true;
    setKeys(file, { OCW_IMAGE_TAG: tag });
    check(
      (deps.setup ?? runNewOcw(dir))(["setup", "--add-missing", "--env-file", file]) === 0,
      "Setup failed",
    );
    const next = readEnv(file).values;
    for (const [key, value] of values)
      check(key === "OCW_IMAGE_TAG" || next.get(key) === value, "Existing setting changed");
    check(
      JSON.stringify(storage(prod, tag)) === JSON.stringify(volumes),
      "Release changes production storage",
    );
    const known = new Set(localMigrations(dir));
    check(
      manifest.migrations.every((name) => known.has(name)),
      "Release lacks a backed-up migration",
    );
    must(run, "build", ["build"]);
    stopped();
    migrating = true;
    must(run, "start database", ["up", "-d", "--no-build", "--wait", "postgres"]);
    must(run, "migrate", ["run", "--rm", "--no-deps", "-T", "migrate"]);
    checkSchema(prod, dir);
    check(inventory(prod) === before, "Production inventory changed during migration");
    must(run, "start release", ["up", "-d", "--no-build", "--wait"]);
    log(`Production is on ${tag}. Keep ${point} private.`);
  } catch (error) {
    if (!migrating) {
      if (changed) {
        check(
          checkoutRelease(git, head).status === 0,
          `Recovery required: restore checkout and config from ${point}`,
        );
        writePrivate(file, prod.text);
      }
      must(run, "restart previous writers", ["start", ...WRITERS]);
    } else {
      log(
        `Migration may have started. Keep maintenance mode on. No automatic restore. See docs/self-hosting/staging.md and ${point}.`,
      );
    }
    throw error;
  }
}

export async function main(argv, deps = {}) {
  const { opts, positionals } = parseArgs(argv, {
    boolean: ["apply", "legacy-tested", "help"],
    string: ["prod"],
  });
  const log = deps.log ?? console.log;
  if (opts.help) {
    log(help);
    return 0;
  }
  const [tag] = positionals;
  if (positionals.length !== 1 || !stable.test(tag)) throw usageError(help);
  const stage = install(realpathSync(deps.stage ?? REPO_ROOT), deps);
  const prod = install(realpathSync(opts.prod ?? "/opt/ocw"), deps);
  check(
    stage.tag === "staging" &&
      stable.test(prod.tag) &&
      stage.project !== prod.project &&
      stage.dir !== prod.dir,
    "Expected separate staging and stable production projects",
  );
  check(
    prod.read("rev-parse", `refs/tags/${prod.tag}^{commit}`) === prod.head,
    "Production checkout does not match its image tag",
  );
  check(compareReleases(tag, prod.tag) > 0, "Target must be newer than production");
  for (const key of Object.keys(process.env)) {
    check(
      !key.startsWith("COMPOSE_") &&
        key !== "OCW_IMAGE_TAG" &&
        !prod.values.has(key) &&
        !stage.values.has(key),
      `Unset shell override ${key} first`,
    );
  }
  const lock = path.join(prod.gitDir, "ocw-promoting");
  if (opts.apply) mkdirSync(lock, { mode: 0o700 });
  try {
    const sha = release(stage, prod, tag);
    const live = deps.inspect ?? inspect;
    const stagingVolumes = storage(stage, stage.tag, live);
    const volumes = storage(prod, prod.tag, live);
    check(!volumes.some((v) => stagingVolumes.includes(v)), "Staging and production share storage");
    const running = runningServices(prod.run);
    check(
      WRITERS.every((s) => running.includes(s)),
      "Production writers must be running before promotion",
    );
    check(
      prod.values.get("OCW_S3_ACCESS_KEY_ID") &&
        (prod.values.get("OCW_S3_SECRET_ACCESS_KEY") || prod.values.get("OCW_S3_SECRET_ACCESS_KEY_FILE")),
      "Object storage backup is required",
    );
    check(
      !(deps.busy ?? workZoneBusy)(prod.file, prod.dir),
      "Work Zone is busy. Finish active turns and approvals first",
    );
    const pending = checkSchema(prod, stage.dir);
    log(
      `${prod.project}: ${prod.tag} → ${tag} (${sha}), ${pending} migrations. Only production data and configuration will be used.`,
    );
    if (compareReleases(prod.tag, "v0.7.0") < 0)
      check(
        opts["legacy-tested"],
        "Complete the 0.6.8 staging checklist before confirming with --legacy-tested",
      );
    if (opts.apply) await apply(prod, tag, sha, volumes, deps, log);
    else log("Checks passed. Re-run with --apply in the maintenance window.");
    return 0;
  } finally {
    if (opts.apply) rmdirSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`ocw promote: ${error.message}`);
    process.exitCode = error.usage ? 2 : 1;
  }
}
