import { randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from "node:fs";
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

const PW = { migrator: "migrator-test-pw", app: "app-test-pw", auth: "auth-test-pw" };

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
/** Set to 1 (in the process, or by a test before it starts its database) for a container per database. */
export const DEDICATED_ENV = "OCW_TEST_PG_DEDICATED";
const TEMPLATE_DB = "ocw_template";

interface SharedServer {
  host: string;
  port: number;
}

interface SharedServers {
  /** A directory of lease files: `<index>.lock` holds the pid of the process using that server. */
  leases: string;
  servers: SharedServer[];
}

interface Lease {
  server: SharedServer;
  release(): void;
}

/**
 * Starts `count` servers and migrates a template database in each, once per integration run. A test file then leases
 * a free server and clones its template (about 0.2 s) instead of starting a container and applying every migration
 * (about 6 s, far more under load). Only one database uses a server at a time, so cluster-wide views such as
 * pg_stat_activity and pg_locks still show that file's connections alone.
 */
export async function startSharedTestServers(count: number): Promise<{ env: string; stop(): Promise<void> }> {
  const started = await startAllOrNone(
    Array.from({ length: count }, async () => {
      const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
        .withDatabase(TEMPLATE_DB)
        .withUsername("postgres")
        .withPassword("postgres")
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
      } catch (err) {
        await container.stop().catch(() => {});
        throw err;
      }
      return container;
    }),
  );
  const leases = mkdtempSync(join(tmpdir(), "ocw-pg-leases-"));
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
 * An exclusive lease on one of the integration run's shared servers, or undefined outside its global setup or when
 * every server is in use. One database per server at a time, so cluster-wide views (pg_stat_activity, pg_locks) and
 * role changes never see another file. Vitest's worker ids are only a hint: they are not unique across projects.
 */
async function leaseSharedServer(): Promise<Lease | undefined> {
  if (!process.env.VITEST_POOL_ID) return undefined;
  // Provided by the integration project's global setup (scripts/vitest/integration-setup.ts).
  const { inject } = await import("vitest");
  const raw = (inject as (key: string) => unknown)(SHARED_SERVERS_KEY);
  if (typeof raw !== "string" || !raw) return undefined;
  const { leases, servers } = JSON.parse(raw) as SharedServers;
  const first = Math.max(0, Number(process.env.VITEST_POOL_ID) - 1);
  for (let i = 0; i < servers.length; i++) {
    const index = (first + i) % servers.length;
    const server = servers[index];
    if (server && tryLease(leases, index)) {
      const file = join(leases, `${index}.lock`);
      return {
        server,
        release: () => {
          try {
            unlinkSync(file);
          } catch {}
        },
      };
    }
  }
  console.warn(`${SHARED_SERVERS_KEY}: every shared server is in use; starting a container of its own`);
  return undefined;
}

async function cloneTestDatabase({ server, release }: Lease): Promise<TestDatabase> {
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
    await admin(`create database ${name} template ${TEMPLATE_DB}`);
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
        await drop();
      } finally {
        release();
      }
    },
  };
}

/**
 * Ephemeral PostgreSQL 18 with pgvector, roles bootstrapped and all migrations + post-migrate applied. In the
 * integration project it is a fresh clone of the worker's migrated template; pass `dedicated` (or a custom `start`)
 * for a container of its own, e.g. to test container lifecycle.
 */
export async function startTestDatabase(
  start?: (create: () => PostgreSqlContainer) => Promise<StartedPostgreSqlContainer>,
  { dedicated = false }: { dedicated?: boolean } = {},
): Promise<TestDatabase> {
  const lease = dedicated || process.env[DEDICATED_ENV] === "1" ? undefined : await leaseSharedServer();
  if (lease) return cloneTestDatabase(lease);
  return startDedicatedDatabase(start ?? ((create) => create().start()));
}

async function startDedicatedDatabase(
  start: (create: () => PostgreSqlContainer) => Promise<StartedPostgreSqlContainer>,
): Promise<TestDatabase> {
  const container = await start(() =>
    new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
      .withDatabase("ocw")
      .withUsername("postgres")
      .withPassword("postgres"),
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
