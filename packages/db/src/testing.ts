import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { bootstrapRoles, runMigrations } from "./migrate";

/** Shared by every PostgreSQL testcontainer. Match the image and PGDATA layout in compose.yaml. */
export const POSTGRES_TEST_IMAGE =
  "pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa";

export interface TestDatabase {
  /** The dedicated container; absent when the database is a clone on the integration run's shared server. */
  container?: StartedPostgreSqlContainer;
  superuserUrl: string;
  migratorUrl: string;
  appUrl: string;
  authUrl: string;
  stop(): Promise<void>;
}

/** An empty, unmigrated database on the worker's shared PostgreSQL server (or a dedicated container). */
export interface EmptyTestDatabase {
  container?: StartedPostgreSqlContainer;
  host: string;
  port: number;
  database: string;
  superuserUrl: string;
  url(user: string, password: string, db?: string): string;
  /** Creates an additional empty database on the same server, dropped automatically on `stop()`. */
  createExtraDatabase(prefix?: string): Promise<string>;
  stop(): Promise<void>;
}

const PW = { migrator: "migrator-test-pw", app: "app-test-pw", auth: "auth-test-pw" };

const PORT_CLAIMS = join(tmpdir(), "ocw-test-ports");
const PORT_CLAIM_MS = 10 * 60_000;

/** Whether this call is the one that may use `port`: a file per port, which only one process can create. */
function claimPort(claims: string, port: number): boolean {
  const file = join(claims, String(port));
  mkdirSync(claims, { recursive: true });
  const age = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (age > PORT_CLAIM_MS) rmSync(file, { force: true });
  try {
    closeSync(openSync(file, "wx"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Host port for a container's port, for `withExposedPorts`. Left to itself Docker picks from 32768–60999, which overlaps
 * the ports macOS gives to servers of the tests themselves (49152–65535). There both can hold the same port without an
 * error, and a test then talks to somebody else's server. A port answers only once its container runs, so each pick is
 * also claimed, for every test run of this machine.
 */
export async function testPort(
  container: number,
  pick = () => 20_000 + Math.floor(Math.random() * 12_768),
  claims = PORT_CLAIMS,
): Promise<{ container: number; host: number }> {
  for (;;) {
    const host = pick();
    const socket = createConnection({ host: "127.0.0.1", port: host });
    const taken = await new Promise<boolean>((resolve) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", () => resolve(false));
    }).finally(() => socket.destroy());
    if (!taken && claimPort(claims, host)) return { container, host };
  }
}

/** Anything a test starts that must be stopped (a started container, a test database, a stack). */
export interface Stoppable {
  stop(): Promise<unknown>;
}

/**
 * Starts several containers at once. If any start fails, the ones that did start are stopped before the first failure
 * is rethrown, so a half-built stack never leaks a container (WINDOWS #213: the shared Ryuk reaper only prunes once
 * every process on the host has disconnected from it, which parallel test runs never allow).
 */
export async function startAllOrNone<const T extends readonly Stoppable[]>(
  starts: {
    readonly [K in keyof T]: Promise<T[K]>;
  },
): Promise<T> {
  const settled = await Promise.allSettled(starts as unknown as readonly Promise<Stoppable>[]);
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    await Promise.allSettled(settled.flatMap((r) => (r.status === "fulfilled" ? [r.value.stop()] : [])));
    throw failed.reason;
  }
  return settled.map((r) => (r as PromiseFulfilledResult<Stoppable>).value) as unknown as T;
}

/** Provided by the integration project's global setup: one migrated server per worker slot. */
export const SHARED_SERVERS_KEY = "ocwTestPgServers";
/** Provided for isolated integration runs so boot-spy tests never observe an extra lazy template seed. */
export const DISABLE_FIXTURE_TEMPLATES_KEY = "ocwDisableFixtureTemplates";
/** Set to 1 (in the process, or by a test before it starts its database) for a container per database. */
export const DEDICATED_ENV = "OCW_TEST_PG_DEDICATED";
const TEMPLATE_DB = "ocw_template";

/** Settings for a server that only ever holds one run's throwaway data: no disk syncs, nothing to survive a crash. */
const THROWAWAY = ["fsync=off", "synchronous_commit=off", "full_page_writes=off"];

/** `pnpm verify` only: the code and the parts of the database a test uses (scripts/vitest/used-code-recorder.mjs). */
interface UsedCodeRecorder {
  seed<M>(key: string, superuserUrl: string, run: () => Promise<M>): Promise<M>;
  cloned(key: string): void;
  closing(superuserUrl: string): Promise<void>;
}
const usedCodeRecorder = () => (globalThis as { __ocwUsedCode?: UsedCodeRecorder }).__ocwUsedCode;

export interface SharedServer {
  host: string;
  port: number;
}

interface SharedServers {
  /** A directory of lease files: `<index>.lock` holds the pid of the process using that server. */
  leases: string;
  servers: SharedServer[];
}

/** One started server of a shared set, held by this process alone until `release()` (safe to call twice). */
export interface Lease {
  server: SharedServer;
  index: number;
  leasesDir: string;
  release(): void;
}

/** What a global setup provides for a set of started servers, and how it stops them. */
export interface SharedSet {
  env: string;
  stop(): Promise<void>;
}

/** Makes started servers leasable, one process at a time each. */
export function shareServers(
  started: readonly (Stoppable & { getHost(): string; getPort(): number })[],
): SharedSet {
  const leases = mkdtempSync(join(tmpdir(), "ocw-test-leases-"));
  const shared: SharedServers = {
    leases,
    servers: started.map((c) => ({ host: c.getHost(), port: c.getPort() })),
  };
  return {
    env: JSON.stringify(shared),
    stop: async () => {
      await Promise.allSettled(started.map((c) => c.stop()));
      rmSync(leases, { recursive: true, force: true });
    },
  };
}

/**
 * Starts `count` servers and migrates a template database in each, once per integration run. A test file then leases
 * a free server and clones its template (about 0.2 s) instead of starting a container and applying every migration
 * (about 6 s, far more under load). Only one database uses a server at a time, so cluster-wide views such as
 * pg_stat_activity and pg_locks still show that file's connections alone. `settings`: more server settings. `ready` runs
 * on each server once its template is migrated.
 */
export async function startSharedTestServers(
  count: number,
  {
    settings = [],
    ready,
  }: { settings?: string[]; ready?: (superuserUrl: string, index: number) => Promise<void> } = {},
): Promise<SharedSet> {
  const started = await startAllOrNone(
    Array.from({ length: count }, async (_, index) => {
      const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
        .withDatabase(TEMPLATE_DB)
        .withUsername("postgres")
        .withPassword("postgres")
        .withCommand(["postgres", ...[...THROWAWAY, ...settings].flatMap((setting) => ["-c", setting])])
        .withExposedPorts(await testPort(5432))
        .start();
      try {
        const host = container.getHost();
        const port = container.getPort();
        await runMigrations({
          superuserUrl: `postgres://postgres:postgres@${host}:${port}/${TEMPLATE_DB}`,
          migratorUrl: `postgres://ocw_migrator:${PW.migrator}@${host}:${port}/${TEMPLATE_DB}`,
          passwords: PW,
          log: () => {},
        });
        await ready?.(`postgres://postgres:postgres@${host}:${port}/${TEMPLATE_DB}`, index);
      } catch (err) {
        await container.stop().catch(() => {});
        throw err;
      }
      return container;
    }),
  );
  return shareServers(started);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes `<index>.lock` for this process, replacing a lock whose process has exited. */
function tryLease(dir: string, index: number): boolean {
  const file = join(dir, `${index}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let owner = Number.NaN;
    try {
      owner = Number(readFileSync(file, "utf8"));
    } catch {
      continue; // released meanwhile
    }
    // A worker that crashed (or never stopped its database) leaves its lock behind; its pid is gone.
    if (!Number.isSafeInteger(owner) || owner <= 0 || alive(owner)) return false;
    try {
      unlinkSync(file);
    } catch {}
  }
  return false;
}

/**
 * An exclusive lease on one of the servers the integration run shares under `key`, or undefined outside its global
 * setup, when every server is in use, or with OCW_TEST_PG_DEDICATED=1. One user per server at a time, so cluster-wide
 * views (pg_stat_activity, pg_locks, Redis MONITOR) and role changes never see another file. Vitest's worker ids are
 * only a hint: they are not unique across projects.
 */
export async function leaseSharedServer(key: string): Promise<Lease | undefined> {
  if (!process.env.VITEST_POOL_ID || process.env[DEDICATED_ENV] === "1") return undefined;
  // Provided by the integration project's global setup (scripts/vitest/integration-setup.ts).
  const { inject } = await import("vitest");
  const raw = (inject as (key: string) => unknown)(key);
  if (typeof raw !== "string" || !raw) return undefined;
  const { leases, servers } = JSON.parse(raw) as SharedServers;
  const first = Math.max(0, Number(process.env.VITEST_POOL_ID) - 1);
  for (let i = 0; i < servers.length; i++) {
    const index = (first + i) % servers.length;
    const server = servers[index];
    if (server && tryLease(leases, index)) {
      const file = join(leases, `${index}.lock`);
      let held = true;
      return {
        server,
        index,
        leasesDir: leases,
        release: () => {
          // A second stop() must never free a lease another file has taken since.
          if (!held) return;
          held = false;
          try {
            unlinkSync(file);
          } catch {}
        },
      };
    }
  }
  console.warn(`${key}: every shared server is in use; starting a container of its own`);
  return undefined;
}

async function cloneFromTemplate({ server, release }: Lease, templateDb: string): Promise<TestDatabase> {
  const name = `ocw_${randomBytes(6).toString("hex")}`;
  const url = (user: string, pw: string, db: string) =>
    `postgres://${user}:${pw}@${server.host}:${server.port}/${db}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: url("postgres", "postgres", "postgres") });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  const drop = () => admin(`drop database if exists ${name} with (force)`);
  const superuserUrl = url("postgres", "postgres", name);
  try {
    await admin(`create database ${name} template ${templateDb}`);
    // A clone keeps the template's objects but not its database-level grants: the bootstrap applies them again.
    await bootstrapRoles(superuserUrl, PW);
  } catch (err) {
    await drop().catch(() => {});
    release();
    throw err;
  }
  return {
    superuserUrl,
    migratorUrl: url("ocw_migrator", PW.migrator, name),
    appUrl: url("ocw_app", PW.app, name),
    authUrl: url("ocw_auth", PW.auth, name),
    stop: async () => {
      try {
        await usedCodeRecorder()?.closing(superuserUrl);
        await drop();
      } finally {
        release();
      }
    },
  };
}

async function cloneTestDatabase(lease: Lease): Promise<TestDatabase> {
  return cloneFromTemplate(lease, TEMPLATE_DB);
}

/**
 * Seeds a named fixture template database once per shared PostgreSQL worker slot (on first use) and returns
 * a fresh isolated clone of it along with the JSON-serializable metadata `seed()` returned.
 * Returns `undefined` when no shared server can be leased (e.g. `OCW_TEST_PG_DEDICATED=1` or outside globalSetup),
 * letting callers fall back to their standard uncached seed path.
 */
export async function startFixtureTemplateDatabase<M>(
  templateKey: string,
  seed: (db: TestDatabase) => Promise<M>,
): Promise<{ db: TestDatabase; meta: M } | undefined> {
  if (process.env.OCW_TEST_NO_FIXTURE_TEMPLATES === "1") return undefined;
  try {
    const { inject } = await import("vitest");
    if ((inject as (key: string) => unknown)(DISABLE_FIXTURE_TEMPLATES_KEY) === "1") return undefined;
  } catch {}
  const lease = await leaseSharedServer(SHARED_SERVERS_KEY);
  if (!lease) return undefined;
  const safeKey = templateKey.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const tplDb = `ocw_tpl_${safeKey}`;
  const usedCode = usedCodeRecorder();
  const metaFile = join(lease.leasesDir, `tpl-${lease.index}-${safeKey}.json`);
  const { host, port } = lease.server;
  const url = (user: string, pw: string, db: string) => `postgres://${user}:${pw}@${host}:${port}/${db}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: url("postgres", "postgres", "postgres") });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };

  let meta: M;
  try {
    let cached: string | undefined;
    try {
      cached = readFileSync(metaFile, "utf8");
    } catch {}
    if (cached !== undefined) {
      meta = JSON.parse(cached) as M;
    } else {
      await admin(`drop database if exists ${tplDb} with (force)`);
      await admin(`create database ${tplDb} template ${TEMPLATE_DB}`);
      const superuserUrl = url("postgres", "postgres", tplDb);
      await bootstrapRoles(superuserUrl, PW);
      const tplHandle: TestDatabase = {
        superuserUrl,
        migratorUrl: url("ocw_migrator", PW.migrator, tplDb),
        appUrl: url("ocw_app", PW.app, tplDb),
        authUrl: url("ocw_auth", PW.auth, tplDb),
        stop: async () => {},
      };
      try {
        meta = await (usedCode
          ? usedCode.seed(safeKey, superuserUrl, () => seed(tplHandle))
          : seed(tplHandle));
      } catch (err) {
        await admin(`drop database if exists ${tplDb} with (force)`).catch(() => {});
        throw err;
      }
      // Terminate any lingering connections to the template DB before cloning from it.
      await admin(
        `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${tplDb}' and pid <> pg_backend_pid()`,
      );
      const fd = openSync(metaFile, "wx");
      try {
        writeSync(fd, JSON.stringify(meta));
      } finally {
        closeSync(fd);
      }
    }
  } catch (err) {
    lease.release();
    throw err;
  }

  usedCode?.cloned(safeKey);
  const db = await cloneFromTemplate(lease, tplDb);
  return { db, meta };
}

/**
 * Ephemeral PostgreSQL 18 with pgvector, roles bootstrapped and all migrations + post-migrate applied. In the
 * integration project it is a fresh clone of the worker's migrated template; pass `dedicated` (or a custom `start`)
 * for a container of its own, e.g. to test container lifecycle.
 */
export async function startTestDatabase(
  start?: (create: () => Promise<PostgreSqlContainer>) => Promise<StartedPostgreSqlContainer>,
  { dedicated = false }: { dedicated?: boolean } = {},
): Promise<TestDatabase> {
  const lease = dedicated ? undefined : await leaseSharedServer(SHARED_SERVERS_KEY);
  if (lease) return cloneTestDatabase(lease);
  return startDedicatedDatabase(start ?? (async (create) => (await create()).start()));
}

async function startDedicatedDatabase(
  start: (create: () => Promise<PostgreSqlContainer>) => Promise<StartedPostgreSqlContainer>,
): Promise<TestDatabase> {
  const container = await start(async () =>
    new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
      .withDatabase("ocw")
      .withUsername("postgres")
      .withPassword("postgres")
      .withExposedPorts(await testPort(5432)),
  );
  const host = container.getHost();
  const port = container.getPort();
  const url = (user: string, pw: string) => `postgres://${user}:${pw}@${host}:${port}/ocw`;
  const superuserUrl = url("postgres", "postgres");
  const migratorUrl = url("ocw_migrator", PW.migrator);
  try {
    await runMigrations({ superuserUrl, migratorUrl, passwords: PW, log: () => {} });
  } catch (err) {
    // A failed migration (a full disk, a broken migration) never leaves the container running (WINDOWS #213).
    await container.stop().catch(() => {});
    throw err;
  }
  return {
    container,
    superuserUrl,
    migratorUrl,
    appUrl: url("ocw_app", PW.app),
    authUrl: url("ocw_auth", PW.auth),
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * An empty (unmigrated) PostgreSQL 18 database with pgvector available on the worker slot's shared server,
 * avoiding a dedicated Docker container for upgrade/migration tests. Falls back to a fresh container outside
 * the integration project's global setup or when `OCW_TEST_PG_DEDICATED=1`.
 */
export async function startEmptyTestDatabase(): Promise<EmptyTestDatabase> {
  const lease = await leaseSharedServer(SHARED_SERVERS_KEY);
  if (lease) {
    const { host, port } = lease.server;
    const database = `ocw_empty_${randomBytes(6).toString("hex")}`;
    const url = (user: string, pw: string, db = database) => `postgres://${user}:${pw}@${host}:${port}/${db}`;
    const admin = async (sql: string) => {
      const client = new pg.Client({ connectionString: url("postgres", "postgres", "postgres") });
      await client.connect();
      try {
        await client.query(sql);
      } finally {
        await client.end();
      }
    };
    const created = [database];
    const dropAll = async () => {
      for (const db of created.reverse()) {
        await admin(`drop database if exists ${db} with (force)`).catch(() => {});
      }
    };
    try {
      await admin(`create database ${database}`);
    } catch (err) {
      await dropAll();
      lease.release();
      throw err;
    }
    return {
      host,
      port,
      database,
      superuserUrl: url("postgres", "postgres"),
      url,
      createExtraDatabase: async (prefix = "extra") => {
        const extra = `ocw_${prefix.replace(/[^a-z0-9_]/gi, "")}_${randomBytes(6).toString("hex")}`;
        await admin(`create database ${extra}`);
        created.push(extra);
        return extra;
      },
      stop: async () => {
        try {
          await dropAll();
        } finally {
          lease.release();
        }
      },
    };
  }

  const database = "ocw";
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase(database)
    .withUsername("postgres")
    .withPassword("postgres")
    .withExposedPorts(await testPort(5432))
    .start();
  const host = container.getHost();
  const port = container.getPort();
  const url = (user: string, pw: string, db = database) => `postgres://${user}:${pw}@${host}:${port}/${db}`;
  return {
    container,
    host,
    port,
    database,
    superuserUrl: url("postgres", "postgres"),
    url,
    createExtraDatabase: async (prefix = "extra") => {
      const extra = `ocw_${prefix.replace(/[^a-z0-9_]/gi, "")}_${randomBytes(6).toString("hex")}`;
      const client = new pg.Client({ connectionString: url("postgres", "postgres", "postgres") });
      await client.connect();
      try {
        await client.query(`create database ${extra}`);
      } finally {
        await client.end();
      }
      return extra;
    },
    stop: async () => {
      await container.stop();
    },
  };
}
