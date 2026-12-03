import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.13.1.1.4 (D-01, D-03; ADR-0051): steer a queued Work Zone prompt into the running turn.
 * `work_prompts.steered_into` is a nullable uuid with no default (the in-flight prompt this one was steered into). A
 * fresh database with every migration and post-migrate applied; rows written the 07.13.1.1.3 way (no new column named)
 * still insert and read null (N-1).
 */

let tdb: TestDatabase;
let db: pg.Client;

const ORG = randomUUID();
const USER = randomUUID();
const DEVICE = randomUUID();
const REPO = randomUUID();
const SESSION = randomUUID();

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  await db.connect();
  await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [ORG, `o-${ORG}`]);
  await db.query("insert into auth.user (id, name, email) values ($1, 'P', $2)", [USER, `${USER}@si.test`]);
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
  const conversation = randomUUID();
  await db.query(
    "insert into app.conversations (id, organization_id, kind, name) values ($1, $2, 'work_session', 'ws')",
    [conversation, ORG],
  );
  await db.query(
    "insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, created_by) values ($1, $2, $3, $4, $5, 'T', $6)",
    [SESSION, ORG, conversation, REPO, DEVICE, USER],
  );
});

afterAll(async () => {
  await db?.end();
  await tdb?.stop();
});

/** A prompt inserted the 07.13.1.1.3 way: `steered_into` is never named. */
async function insertPrompt(position: number): Promise<string> {
  const prompt = randomUUID();
  await db.query(
    "insert into app.work_prompts (id, organization_id, work_session_id, author_user_id, body, position) values ($1, $2, $3, $4, 'hi', $5)",
    [prompt, ORG, SESSION, USER, position],
  );
  return prompt;
}

async function steeredInto(prompt: string): Promise<string | null> {
  const r = await db.query("select steered_into from app.work_prompts where id = $1", [prompt]);
  return r.rows[0].steered_into;
}

describe("work_prompts.steered_into (07.13.1.1.4 D-01, D-03)", () => {
  it("is a nullable uuid with no default", async () => {
    const r = await db.query(
      `select data_type, is_nullable, column_default from information_schema.columns
       where table_schema = 'app' and table_name = 'work_prompts' and column_name = 'steered_into'`,
    );
    expect(r.rows).toEqual([{ data_type: "uuid", is_nullable: "YES", column_default: null }]);
  });

  it("a row written the 07.13.1.1.3 way inserts and reads null (N-1)", async () => {
    const prompt = await insertPrompt(1);
    expect(await steeredInto(prompt)).toBeNull();
  });

  it("is set to another prompt of the session and cleared back to null", async () => {
    const main = await insertPrompt(2);
    const steer = await insertPrompt(3);
    await db.query("update app.work_prompts set steered_into = $2 where id = $1", [steer, main]);
    expect(await steeredInto(steer)).toBe(main);
    await db.query("update app.work_prompts set steered_into = null where id = $1", [steer]);
    expect(await steeredInto(steer)).toBeNull();
  });
});
