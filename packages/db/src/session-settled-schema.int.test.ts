import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.13.1.1.2 (D-01, D-03; ADR-0049): the settled state of a Work Zone session. `work_sessions.settled_at` is a
 * nullable timestamptz with no default, set when a person or the session's agent settles the session and cleared by a
 * new prompt or Move back to active. A fresh database with every migration and post-migrate applied; rows written the
 * 07.13.1.1 way (no new column named) still insert and read null (N-1).
 */

let tdb: TestDatabase;
let db: pg.Client;

const ORG = randomUUID();
const USER = randomUUID();
const DEVICE = randomUUID();
const REPO = randomUUID();

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  await db.connect();
  await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [ORG, `o-${ORG}`]);
  await db.query("insert into auth.user (id, name, email) values ($1, 'P', $2)", [USER, `${USER}@ss.test`]);
  await db.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'P', 'admin')",
    [ORG, USER],
  );
  await db.query(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'srv', 'linux', $4)",
    [DEVICE, ORG, USER, `tok-${DEVICE}`],
  );
  await db.query(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, $4, 'repo')",
    [REPO, ORG, DEVICE, `l-${REPO}`],
  );
});

afterAll(async () => {
  await db?.end();
  await tdb?.stop();
});

/** A session inserted the 07.13.1.1 way: `settled_at` is never named. */
async function insertSession(): Promise<string> {
  const session = randomUUID();
  const conversation = randomUUID();
  await db.query(
    "insert into app.conversations (id, organization_id, kind, name) values ($1, $2, 'work_session', 'ws')",
    [conversation, ORG],
  );
  await db.query(
    "insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, created_by) values ($1, $2, $3, $4, $5, 'T', $6)",
    [session, ORG, conversation, REPO, DEVICE, USER],
  );
  return session;
}

async function settledAt(session: string): Promise<Date | null> {
  const r = await db.query("select settled_at from app.work_sessions where id = $1", [session]);
  return r.rows[0].settled_at;
}

describe("work_sessions.settled_at (07.13.1.1.2 D-01, D-03)", () => {
  it("is a nullable timestamptz with no default", async () => {
    const r = await db.query(
      `select data_type, is_nullable, column_default from information_schema.columns
       where table_schema = 'app' and table_name = 'work_sessions' and column_name = 'settled_at'`,
    );
    expect(r.rows).toEqual([
      { data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
    ]);
  });

  it("a row written the 07.13.1.1 way inserts and reads null (N-1)", async () => {
    const session = await insertSession();
    expect(await settledAt(session)).toBeNull();
  });

  it("is set to a timestamp and cleared back to null", async () => {
    const session = await insertSession();
    const at = new Date("2026-12-01T10:00:00.000Z");
    await db.query("update app.work_sessions set settled_at = $2 where id = $1", [session, at]);
    expect((await settledAt(session))?.toISOString()).toBe(at.toISOString());
    await db.query("update app.work_sessions set settled_at = null where id = $1", [session]);
    expect(await settledAt(session)).toBeNull();
  });
});
