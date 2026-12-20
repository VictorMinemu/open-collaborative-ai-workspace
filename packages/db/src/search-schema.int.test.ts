import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_DIR } from "./migrate";
import {
  botTasks,
  researchRuns,
  researchSubquestions,
  searchChunks,
  searchDocuments,
  webProviderStats,
  webResearchSettings,
  webSources,
} from "./schema/app";
import { createTenantDb, type TenantDb } from "./tenant";
import { POSTGRES_TEST_IMAGE, startTestDatabase, type TestDatabase } from "./testing";

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;
let tenant: TenantDb;
const A = randomUUID(),
  B = randomUUID(),
  ANA = randomUUID(),
  MIA = randomUUID(),
  SAM = randomUUID(),
  LEO = randomUUID();
const MODEL = "intfloat/multilingual-e5-small@614241f622f5";
const VECTOR = "array_fill(1::real,array[1024])::halfvec";
const q = (query: string, params: unknown[] = []) => app.query(query, params);
async function asApp<T>(org: string | null, user: string | null, body: () => Promise<T>) {
  await q("begin");
  try {
    await q("select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)", [
      org ?? "",
      user ?? "",
    ]);
    return await body();
  } finally {
    await q("rollback");
  }
}

async function seed(org: string, owner: string, tag: string) {
  const c = (query: string, params: unknown[] = []) => db.query(query, params);
  await c("insert into auth.organization (id,name,slug) values ($1,$2,$2)", [org, tag]);
  for (const person of org === A ? [ANA, MIA, SAM] : [LEO]) {
    await c("insert into auth.user(id,name,email) values ($1,'Member',$2)", [
      person,
      `${person}@example.test`,
    ]);
    await c(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member',$3)",
      [org, person, person === SAM ? "admin" : "standard"],
    );
  }
  const bot = randomUUID(),
    conv = randomUUID(),
    other = randomUUID(),
    col = randomUUID(),
    msg = randomUUID(),
    card = randomUUID(),
    attachment = randomUUID(),
    saved = randomUUID(),
    scope = randomUUID(),
    memory = randomUUID(),
    task = randomUUID();
  await c(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id) values ($1,$2,'Nova','nova','x','mock','m')",
    [bot, org],
  );
  await c(
    "insert into app.conversations(id,organization_id,kind,name,layout) values ($1,$2,'channel','Board','board'),($3,$2,'channel','Other','text')",
    [conv, org, other],
  );
  await c("insert into app.boards(conversation_id,organization_id) values ($1,$2)", [conv, org]);
  await c(
    "insert into app.board_columns(id,organization_id,conversation_id,name,rank,category) values ($1,$2,$3,'Backlog','a0','backlog')",
    [col, org, conv],
  );
  await c(
    `insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body)
    values ($1,$2,$3,1,'user',$4,$6), ($5,$2,$3,2,'user',$4,'Board root')`,
    [msg, org, conv, owner, card, tag],
  );
  await c(
    "insert into app.board_cards(message_id,organization_id,conversation_id,column_id,rank,title,version) values ($1,$2,$3,$4,'a0','Presupuesto',3)",
    [card, org, conv, col],
  );
  await c(
    "insert into app.attachments(id,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,status) values ($1,$2,$3,$4,$5,'cost.txt','text/plain',12,'ready')",
    [attachment, org, conv, msg, owner],
  );
  await c(
    "insert into app.saved_files(id,organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256,version) values ($1,$2,$3,'saved.txt',$4,12,'text/plain',repeat('f',64),4)",
    [saved, org, owner, tag],
  );
  await c(
    "insert into app.memory_scopes(id,organization_id,kind,agent_id,owner_user_id) values ($1,$2,'personal',$3,$4)",
    [scope, org, bot, owner],
  );
  await c(
    "insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind,version) values ($1,$2,$3,'id.md',$4,8,'user',5)",
    [memory, org, scope, tag],
  );
  await c(
    "insert into app.bot_tasks(id,organization_id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at) values ($1,$2,$3,$4,$5,$6,$6,'goal',10,now()+interval '1 hour')",
    [task, org, bot, conv, owner, randomUUID()],
  );
  return { org, owner, conv, other, msg, card, attachment, saved, scope, memory, task };
}

type World = Awaited<ReturnType<typeof seed>>;
let a: World, b: World;

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  await db.connect();
  app = new pg.Client({ connectionString: tdb.appUrl });
  await app.connect();
  tenant = createTenantDb(tdb.appUrl);
  a = await seed(A, MIA, "zqmemmia");
  b = await seed(B, LEO, "zqleo");
});
afterAll(async () => {
  await tenant?.close();
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

describe("07.28 search migration", () => {
  it("startTestDatabase runs POSTGRES_TEST_IMAGE and vector's extversion is 0.8.7", async () => {
    const ext = await db.query(
      "select extversion, extnamespace::regnamespace::text as schema from pg_extension where extname = 'vector'",
    );
    expect(ext.rows).toEqual([{ extversion: "0.8.7", schema: "public" }]);
    expect(POSTGRES_TEST_IMAGE).toMatch(/^pgvector\/pgvector:0\.8\.7-pg18-trixie@sha256:[0-9a-f]{64}$/);
    const baseline = readFileSync(new URL("../scripts/upgrade-baseline.mjs", import.meta.url), "utf8");
    expect(baseline).toContain(POSTGRES_TEST_IMAGE);
  });

  it("the migration's guard refuses a database without vector with 'install pgvector >= 0.8 as a superuser: CREATE EXTENSION vector'", async () => {
    const folders = readdirSync(MIGRATIONS_DIR).filter((d) => /^\d{14}_search$/.test(d));
    expect(folders).toHaveLength(1);
    const migration = readFileSync(join(MIGRATIONS_DIR, folders[0] ?? "", "migration.sql"), "utf8");
    const [guard] = migration.split("--> statement-breakpoint");
    // The same ephemeral cluster's postgres database is untouched by bootstrap. No need to drop an extension.
    const url = new URL(tdb.migratorUrl);
    url.pathname = "/postgres";
    const bare = new pg.Client({ connectionString: url.href });
    await bare.connect();
    try {
      await expect(bare.query(guard ?? "")).rejects.toThrow(
        "install pgvector >= 0.8 as a superuser: CREATE EXTENSION vector",
      );
    } finally {
      await bare.end();
    }
  });
});

const TABLES = [
  "web_page_cache",
  "web_sources",
  "web_provider_stats",
  "web_research_settings",
  "web_eval_runs",
  "search_documents",
  "search_chunks",
  "research_runs",
  "research_subquestions",
  "research_notes",
];
const DEFINERS = [
  "search_index_counts",
  "search_pending_orgs",
  "search_backfill_batch",
  "search_source_owner",
  "purge_web_cache",
];

describe("07.28 storage and privileges", () => {
  it("every § 3.1 table has FORCE RLS, the tenant policy and no TRUNCATE for app", async () => {
    const { rows } = await db.query(
      `select c.relname as name,c.relrowsecurity as rls,c.relforcerowsecurity as force,
      has_table_privilege('ocw_app',c.oid,'truncate') as truncate,
      array_agg(p.polname::text order by p.polname) as policies
      from pg_class c join pg_policy p on p.polrelid=c.oid
      where c.relnamespace='app'::regnamespace and c.relname=any($1)
      group by c.oid`,
      [TABLES],
    );
    expect(rows).toHaveLength(TABLES.length);
    for (const row of rows) {
      const owner = row.name.startsWith("search_");
      expect(row).toMatchObject({
        rls: true,
        force: true,
        truncate: false,
        policies: owner ? [`${row.name}_owner_only`, "tenant_isolation"] : ["tenant_isolation"],
      });
    }
    const policies = await db.query(
      "select * from pg_policies where schemaname='app' and tablename in ('search_documents','search_chunks') and permissive='RESTRICTIVE' and cmd='ALL' and qual is not null and with_check is not null",
    );
    expect(policies.rowCount).toBe(2);
  });
  it("only ocw_app can execute the API helpers, with a fixed search path and no access to trigger entry points", async () => {
    const { rows } = await db.query(
      `select p.proname as name, p.prosecdef, p.proconfig, p.proowner::regrole::text as owner,
      has_function_privilege('ocw_app',p.oid,'execute') as app,
      has_function_privilege('ocw_auth',p.oid,'execute') as auth,
      has_function_privilege('public',p.oid,'execute') as public
      from pg_proc p where p.pronamespace='app'::regnamespace and p.proname=any($1)`,
      [[...DEFINERS, "search_forget_source"]],
    );
    expect(rows).toHaveLength(DEFINERS.length + 1);
    for (const row of rows)
      expect(row).toMatchObject({
        prosecdef: true,
        proconfig: ["search_path=app, pg_temp"],
        owner: "ocw_migrator",
        app: DEFINERS.includes(row.name),
        auth: false,
        public: false,
      });
  });
  it("keeps source validators and the shared enumeration private and invoker-only", async () => {
    const { rows } = await db.query(
      `select p.proname,p.prosecdef,
      has_function_privilege('ocw_app',p.oid,'execute') as app,
      has_function_privilege('ocw_auth',p.oid,'execute') as auth,
      has_function_privilege('public',p.oid,'execute') as public
      from pg_proc p where p.pronamespace='app'::regnamespace and p.proname=any($1)`,
      [["search_chunk_scope", "search_document_source", "search_index_state"]],
    );
    expect(rows).toHaveLength(3);
    for (const row of rows)
      expect(row).toMatchObject({ prosecdef: false, app: false, auth: false, public: false });
    await expect(
      asApp(A, SAM, () => q("select * from app.search_index_state($1,$2)", [A, MODEL])),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("DB literal lists equal the Drizzle column enums", async () => {
    // The contracts for these enums land separately in wave one.
    const checks = {
      web_sources_scope_kind_check: webSources.scopeKind.enumValues,
      web_sources_read_outcome_check: webSources.readOutcome.enumValues,
      web_sources_provider_check: webSources.provider.enumValues,
      web_provider_stats_provider_check: webProviderStats.provider.enumValues,
      web_research_settings_providers_check: webResearchSettings.disabledProviders.enumValues,
      research_runs_depth_check: researchRuns.depth.enumValues,
      research_runs_phase_check: researchRuns.phase.enumValues,
      research_runs_end_reason_check: researchRuns.endReason.enumValues,
      research_subquestions_state_check: researchSubquestions.state.enumValues,
      search_documents_source_kind_check: searchDocuments.sourceKind.enumValues,
      search_chunks_source_kind_check: searchChunks.sourceKind.enumValues,
      bot_tasks_kind_check: botTasks.kind.enumValues,
    };
    const { rows } = await db.query<{ name: keyof typeof checks; def: string }>(
      `select conname as name,pg_get_constraintdef(oid) as def from pg_constraint
      where connamespace='app'::regnamespace and contype='c' and conname=any($1)`,
      [Object.keys(checks)],
    );
    expect(rows).toHaveLength(Object.keys(checks).length);
    for (const { name, def } of rows) {
      const values = [...def.matchAll(/'([^']*)'/g)].map((m) => m[1]);
      expect(values.sort(), name).toEqual([...checks[name]].sort());
    }
  });

  it("bounds the number of AI generation read sources and requires an array", async () => {
    const insert = `insert into app.ai_generations(organization_id,conversation_id,assistant_message_id,requester_user_id,backend,provider,model_id,status,instance_id,read_sources)
      values ($1,$2,$3,$4,'mock','mock','m','completed','api-1',$5::jsonb)`;
    const sources = Array.from({ length: 20 }, (_, n) => ({ n: n + 1 }));
    const add = (value: unknown) =>
      asApp(A, MIA, () => q(insert, [A, a.conv, a.msg, MIA, JSON.stringify(value)]));
    expect((await add(sources)).rowCount).toBe(1);
    for (const value of [[...sources, { n: 21 }], {}])
      await expect(add(value)).rejects.toMatchObject({
        code: "23514",
        constraint: "ai_generations_read_sources_check",
      });
  });

  it("web_eval_runs allows one running row per organization", async () => {
    const insert =
      "insert into app.web_eval_runs (organization_id,started_by,status) values ($1,$2,'running')";
    await db.query(insert, [B, LEO]);
    await asApp(A, SAM, async () => {
      await q(insert, [A, SAM]);
      await q("update app.web_eval_runs set status='done',finished_at=now() where organization_id=$1", [A]);
      await q(insert, [A, SAM]);
      await expect(q(insert, [A, SAM])).rejects.toMatchObject({ code: "23505" });
    });
  });
  it("app.purge_web_cache deletes only expired rows and returns a count", async () => {
    await db.query(
      `insert into app.web_page_cache(organization_id,url_hash,final_url,host,title,text,content_type,outcome,expires_at)
      select org, repeat(h,64), 'https://a.test/','a.test','Title','Page','text/plain','read',now()+expiry
      from (values ($1::uuid,'a',interval '-2 hours'),($2::uuid,'a',interval '-1 hour'),($1::uuid,'b',interval '1 hour')) x(org,h,expiry)`,
      [A, B],
    );
    await asApp(null, null, async () => {
      for (const n of [1, 1, 0])
        expect((await q("select app.purge_web_cache(1) as n")).rows).toEqual([{ n }]);
      await q("select set_config('app.organization_id',$1,true)", [A]);
      expect((await q("select url_hash from app.web_page_cache")).rows).toEqual([
        { url_hash: "b".repeat(64) },
      ]);
    });
    await asApp(A, ANA, async () => {
      expect((await q("select app.purge_web_cache(10) as n")).rows).toEqual([{ n: 0 }]);
    });
  });
  it("enforces bounded, distinct sources, research literals, and page byte limits", async () => {
    const addSource = `insert into app.web_sources(organization_id,scope_kind,scope_key,n,url,url_hash,host,title,provider)
      values ($1,'turn','e',$2,'https://a.test/',$3,'a.test','Title','direct')`;
    for (const [n, hash] of [
      [1, "d"],
      [2, "c"],
    ] as const)
      await asApp(A, ANA, async () => {
        await q(addSource, [A, 1, "c".repeat(64)]);
        await expect(q(addSource, [A, n, hash.repeat(64)])).rejects.toMatchObject({ code: "23505" });
      });
    await asApp(A, ANA, async () => {
      await expect(
        q(
          `insert into app.web_page_cache(organization_id,url_hash,final_url,host,title,text,content_type,outcome,expires_at)
        values ($1,repeat('f',64),'https://a.test/','a.test','Title',repeat('é',200001),'text/plain','read',now())`,
          [A],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
    await asApp(A, ANA, async () => {
      await expect(q("update app.bot_tasks set kind='unknown' where id=$1", [a.task])).rejects.toMatchObject({
        code: "23514",
      });
    });
  });
});

const addRun = `insert into app.research_runs(organization_id,task_id,question,depth,phase,max_turns,max_searches,max_reads,max_minutes)
  values ($1,$2,'What?', 'quick','planning',4,5,10,5)`;
const addQuestion = `insert into app.research_subquestions(id,organization_id,task_id,ord,text,state,added_in) values ($1,$2,$3,$4,'Who?','pending','plan')`;
const addNote = `insert into app.research_notes(organization_id,task_id,sub_question_id,web_source_id,quote,finding,verified)
  values ($1,$2,$3,$4,'A checked source quotation.','Found',true)`;
async function seedResearch(w: World) {
  const source = randomUUID(),
    question = randomUUID();
  await db.query("update app.bot_tasks set kind='research' where id=$1", [w.task]);
  await db.query(addRun, [w.org, w.task]);
  await db.query(addQuestion, [question, w.org, w.task, 1]);
  await db.query(
    `insert into app.web_sources(id,organization_id,scope_kind,scope_key,n,url,url_hash,host,title,provider)
    values ($1,$2,'task',$3,1,'https://a.test/',repeat('f',64),'a.test','Title','wikipedia')`,
    [source, w.org, w.task],
  );
  return { source, question };
}

describe("research references", () => {
  it("refuses forged task, question and source IDs even when the row names the caller's own organization", async () => {
    await expect(asApp(A, ANA, () => q(addRun, [A, b.task]))).rejects.toMatchObject({
      code: "23503",
      constraint: "research_runs_task_fk",
    });
    const local = await seedResearch(a),
      remote = await seedResearch(b);
    for (const [stmt, params] of [
      [addQuestion, [randomUUID(), A, b.task, 2]],
      [addNote, [A, a.task, remote.question, local.source]],
      [addNote, [A, a.task, local.question, remote.source]],
    ] as const) {
      await expect(asApp(A, ANA, () => q(stmt, [...params]))).rejects.toMatchObject({ code: "23503" });
    }
    await expect(
      asApp(A, ANA, async () => {
        const otherTask = randomUUID(),
          otherQuestion = randomUUID(),
          event = randomUUID();
        await q(
          `insert into app.bot_tasks(id,organization_id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at,kind)
        select $1,organization_id,agent_id,$4,requester_user_id,$2,$2,goal,max_turns,deadline_at,kind from app.bot_tasks where id=$3`,
          [otherTask, event, a.task, a.other],
        );
        await q(addRun, [A, otherTask]);
        await q(addQuestion, [otherQuestion, A, otherTask, 1]);
        await q(addNote, [A, a.task, otherQuestion, local.source]);
      }),
    ).rejects.toMatchObject({ code: "23503", constraint: "research_notes_question_fk" });
    await asApp(A, ANA, async () => {
      await q(addNote, [A, a.task, local.question, local.source]);
      await q("delete from app.bot_tasks where id=$1", [a.task]);
      for (const table of ["research_runs", "research_subquestions", "research_notes"]) {
        expect((await q(`select task_id from app.${table}`)).rowCount).toBe(0);
      }
    });
  });
});

const addSavedDoc = `insert into app.search_documents(organization_id,source_kind,saved_file_id,owner_user_id,source_version,title,body)
  values ($1,'saved_file',$2,$3,4,'Notas','zqsaved') returning id`;
const addChunk = `insert into app.search_chunks(organization_id,source_kind,message_id,document_id,memory_file_id,conversation_id,memory_scope_id,owner_user_id,source_version,chunk_no,model_id,embedding,text)
  values ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,${VECTOR},$11)`;
const pending = "select * from app.search_pending_orgs($1,100)";
const counts = "select * from app.search_index_counts($1,$2) order by corpus";
const batch = "select * from app.search_backfill_batch($1,$2,$3,$4)";
const owner = "select app.search_source_owner($1,$2,$3) as owner";

describe("indexing and backfill", () => {
  it("app.search_index_counts and app.search_backfill_batch return ids and counts only", async () => {
    await asApp(A, null, async () => {
      // An edit in the same second as the post still advances the durable message version.
      await q(
        `insert into app.message_versions(organization_id,message_id,version,kind,body,edited_by_kind) values ($1,$2,1,'edit','old','user')`,
        [A, a.msg],
      );
      await q("update app.messages set body='edited',edited_at=now() where id=$1", [a.msg]);
      const indexed = await q(counts, [A, MODEL]);
      expect(indexed.rows).toEqual([
        { corpus: "cards", words: 0, meaning_indexed: 0, total: 1 },
        { corpus: "files", words: 0, meaning_indexed: 0, total: 2 },
        { corpus: "memory", words: 1, meaning_indexed: 0, total: 1 },
        { corpus: "messages", words: 2, meaning_indexed: 0, total: 2 },
      ]);
      const work = [
        ["attachment", a.attachment, 1],
        ["card", a.card, 3],
        ["memory_file", a.memory, 5],
        ["message", a.msg, 2],
        ["message", a.card, 1],
        ["saved_file", a.saved, 4],
      ] as const;
      const expected = work
        .map(([kind, id, source_version]) => ({ kind, id, source_version, cursor: `${kind}:${id}` }))
        .sort((x, y) => (x.cursor < y.cursor ? -1 : 1));
      const all: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 3; i++) {
        const rows: pg.QueryResult = await q(batch, [A, MODEL, cursor, 2]);
        expect(rows.rowCount).toBe(2);
        all.push(...rows.rows);
        cursor = rows.rows[1].cursor;
      }
      expect(all).toEqual(expected);
      expect((await q(batch, [A, MODEL, cursor, 2])).rowCount).toBe(0);
      for (const off of [null, ""])
        expect((await q(batch, [A, off, null, 20])).rows).toEqual(
          expected.filter((x) => x.kind !== "message" && x.kind !== "memory_file"),
        );
      // Detached uploads, deleted messages and memory, and a deleted card root must never come back.
      await q("update app.messages set deleted_at=now()");
      await q("update app.memory_files set deleted_at=now()"); // owner RLS keeps the private file hidden
      expect((await q(batch, [A, MODEL, null, 20])).rows.map((r) => r.kind)).toEqual([
        "memory_file",
        "saved_file",
      ]);
    });
    await asApp(null, null, async () => {
      const { rows } = await q(pending, [MODEL]);
      expect(rows).toEqual(expect.arrayContaining([{ organization_id: A }, { organization_id: B }]));
      expect((await q("select * from app.search_pending_orgs($1,1)", [MODEL])).rowCount).toBe(1);
    });
  });
  it("only indexes live, sent chat attachments, excluding Work Zone and stale or mismatched parents", async () => {
    await asApp(A, null, async () => {
      const ws = randomUUID(),
        message = randomUUID();
      await q("insert into app.conversations(id,organization_id,kind) values ($1,$2,'work_session')", [
        ws,
        A,
      ]);
      await q(
        "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,body) values ($1,$2,$3,1,'user','work')",
        [message, A, ws],
      );
      await q(
        `insert into app.attachments(organization_id, conversation_id, message_id, uploader_id, filename, declared_type, size_bytes, status)
        values ($1,$2,null,$3,'draft.txt','text/plain',1,'ready'), ($1,$2,$4,$3,'pending.txt','text/plain',1,'pending'),
          ($1,$2,$5,$3,'wrong.txt','text/plain',1,'ready'),($1,$6,$7,$3,'work.txt','text/plain',1,'ready')`,
        [A, a.conv, MIA, a.msg, b.msg, ws, message],
      );
      const files = async () =>
        (await q(batch, [A, MODEL, null, 20])).rows.filter((r) => r.kind === "attachment").map((r) => r.id);
      expect(await files()).toEqual([a.attachment]);
      expect((await q(batch, [A, MODEL, null, 20])).rows.map((r) => r.id)).not.toContain(message);
      await q("update app.messages set status='failed' where id=$1", [a.msg]);
      expect(await files()).toEqual([]);
      await q("update app.messages set status='completed' where id=$1", [a.msg]);
      await q("update app.attachments set purged_at=now() where id=$1", [a.attachment]);
      expect(await files()).toEqual([]);
    });
    for (const change of ["message_id=null", "status='rejected'", "deleted_at=now()", "purged_at=now()"]) {
      await expect(
        asApp(A, null, async () => {
          await q(`update app.attachments set ${change} where id=$1`, [a.attachment]);
          await q(
            `insert into app.search_documents (organization_id, source_kind, attachment_id,conversation_id,source_version,title,body)
          values ($1,'attachment',$2,$3,1,'x','x')`,
            [A, a.attachment, a.conv],
          );
        }),
      ).rejects.toMatchObject({ code: "23503" });
    }
  });
  it("checks the live conversation on a direct card index write too", async () => {
    await expect(
      asApp(A, null, async () => {
        await q("update app.conversations set kind='work_session',layout='text' where id=$1", [a.conv]);
        expect((await q(batch, [A, MODEL, null, 20])).rows.map((r) => r.id)).not.toContain(a.card);
        await q(
          `insert into app.search_documents(organization_id,source_kind,card_message_id,conversation_id,source_version,title,body)
         values ($1,'card',$2,$3,3,'old','old')`,
          [A, a.card, a.conv],
        );
      }),
    ).rejects.toMatchObject({ code: "23503" });
  });
  it("never enumerates another tenant or exposes personal ids in a member session", async () => {
    for (const [org, user] of [
      [null, null],
      [A, null],
      [A, SAM],
      [A, MIA],
    ] as const) {
      await asApp(org, user, async () => {
        expect((await q(batch, [B, MODEL, null, 20])).rows).toEqual([]);
        expect((await q(counts, [B, MODEL])).rows).toEqual([]);
        expect((await q(owner, [B, "saved_file", b.saved])).rows).toEqual([{ owner: null }]);
        if (user) {
          expect((await q(batch, [A, MODEL, null, 20])).rows).toEqual([]);
          expect((await q(owner, [A, "saved_file", a.saved])).rows).toEqual([{ owner: null }]);
        }
        if (org) expect((await q(pending, [MODEL])).rows).toEqual([]);
      });
    }
    await asApp(A, null, async () => {
      for (const [kind, id] of [
        ["saved_file", a.saved],
        ["memory_file", a.memory],
      ]) {
        expect((await q(owner, [A, kind, id])).rows).toEqual([{ owner: MIA }]);
      }
      expect((await q(owner, [A, "memory_file", b.memory])).rows).toEqual([{ owner: null }]);
    });
  });
  it("distinguishes missing documents from missing embeddings and stops scheduling fully indexed tenants", async () => {
    await asApp(A, null, async () => {
      await q("select set_config('app.user_id',$1,true)", [MIA]);
      await q("update app.memory_files set deleted_at=now()");
      await q("update app.messages set deleted_at=now()");
      const doc = (await q(addSavedDoc, [A, a.saved, MIA])).rows[0].id;
      await q("select set_config('app.user_id','',true)");
      expect((await q(batch, [A, "", null, 20])).rows).toEqual([]);
      expect((await q(batch, [A, MODEL, null, 20])).rows).toEqual([
        { kind: "document", id: doc, source_version: 4, cursor: `document:${doc}` },
      ]);
      expect((await q(owner, [A, "document", doc])).rows).toEqual([{ owner: MIA }]);
      await q("select set_config('app.user_id',$1,true)", [MIA]);
      await q(addChunk, [A, "document", null, doc, null, null, null, MIA, 4, MODEL, "zqsaved"]);
      await q("select set_config('app.user_id','',true)");
      expect((await q(batch, [A, MODEL, null, 20])).rows).toEqual([]);
      expect((await q(batch, [A, "next", null, 20])).rows).toMatchObject([{ kind: "document", id: doc }]);
      expect((await q(counts, [A, MODEL])).rows.find((r) => r.corpus === "files")).toEqual({
        corpus: "files",
        words: 1,
        meaning_indexed: 1,
        total: 1,
      });
      await q("select set_config('app.organization_id','',true)");
      expect((await q(pending, [MODEL])).rows).toEqual([{ organization_id: B }]);
    });
  });
});

describe("source binding, privacy and freshness", () => {
  let savedDoc: string, attachmentDoc: string, cardDoc: string, remoteDoc: string;
  beforeAll(async () => {
    savedDoc = (await db.query(addSavedDoc, [A, a.saved, MIA])).rows[0].id;
    remoteDoc = (await db.query(addSavedDoc, [B, b.saved, LEO])).rows[0].id;
    attachmentDoc = (
      await db.query(
        `insert into app.search_documents(organization_id,source_kind,attachment_id,conversation_id,source_version,title,body)
      values ($1,'attachment',$2,$3,1,'Costes','contratación de servicios') returning id`,
        [A, a.attachment, a.conv],
      )
    ).rows[0].id;
    cardDoc = (
      await db.query(
        `insert into app.search_documents(organization_id,source_kind,card_message_id,conversation_id,source_version,title,body)
      values ($1,'card',$2,$3,3,'Presupuesto','office chairs') returning id`,
        [A, a.card, a.conv],
      )
    ).rows[0].id;
    await db.query(addChunk, [A, "message", a.msg, null, null, a.conv, null, null, 1, MODEL, "hello"]);
    await db.query(addChunk, [A, "document", null, savedDoc, null, null, null, MIA, 4, MODEL, "zqsaved"]);
    await db.query(addChunk, [
      A,
      "document",
      null,
      attachmentDoc,
      null,
      a.conv,
      null,
      null,
      1,
      MODEL,
      "Costes",
    ]);
    await db.query(addChunk, [
      A,
      "document",
      null,
      cardDoc,
      null,
      a.conv,
      null,
      null,
      3,
      MODEL,
      "Presupuesto",
    ]);
    await db.query(addChunk, [
      A,
      "memory_file",
      null,
      null,
      a.memory,
      null,
      a.scope,
      MIA,
      5,
      MODEL,
      "zqmemmia",
    ]);
    await db.query(addChunk, [B, "document", null, remoteDoc, null, null, null, LEO, 4, MODEL, "zqleo"]);
  });
  it("the restrictive owner policy hides Mia's saved-file document and chunks from Ana and from Sam", async () => {
    for (const person of [ANA, SAM, null, MIA])
      await asApp(A, person, async () => {
        const expected = person === MIA;
        expect(
          (await q("select title from app.search_documents where owner_user_id is not null")).rowCount,
        ).toBe(expected ? 1 : 0);
        expect(
          (await q("select text from app.search_chunks where owner_user_id is not null order by text")).rows,
        ).toEqual(expected ? [{ text: "zqmemmia" }, { text: "zqsaved" }] : []);
        if (!expected) {
          expect((await q("update app.search_documents set body='x' where id=$1", [savedDoc])).rowCount).toBe(
            0,
          );
          expect(
            (await q("delete from app.search_chunks where memory_file_id=$1", [a.memory])).rowCount,
          ).toBe(0);
        }
      });
    await asApp(B, LEO, async () => {
      expect((await q("select text from app.search_chunks")).rows).toEqual([{ text: "zqleo" }]);
    });
  });
  it("a writer cannot relabel personal chunks, supply a different scope, or forge a source FK", async () => {
    for (const values of [
      [A, "message", b.msg, null, null, b.conv, null, null, 1],
      [A, "message", a.msg, null, null, a.other, null, null, 1],
      [A, "document", null, remoteDoc, null, null, null, ANA, 4],
      [A, "document", null, savedDoc, null, a.conv, null, null, 4],
      [A, "document", null, savedDoc, null, null, null, ANA, 4],
      [A, "memory_file", null, null, a.memory, null, a.scope, null, 5],
      [A, "memory_file", null, null, a.memory, null, b.scope, ANA, 5],
      [A, "memory_file", null, null, b.memory, null, b.scope, ANA, 5],
      [A, "message", a.msg, cardDoc, null, a.conv, null, null, 1],
    ]) {
      await expect(asApp(A, ANA, () => q(addChunk, [...values, "other", "forged"]))).rejects.toMatchObject({
        code: expect.stringMatching(/^(23503|23514|42501)$/),
      });
    }
    const unindexed = (
      await db.query(
        `insert into app.saved_files(organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256)
      values ($1,$2,'other.txt','other',1,'text/plain',repeat('e',64)) returning id`,
        [B, LEO],
      )
    ).rows[0].id;
    for (const [kind, col, source] of [
      ["attachment", "attachment_id", b.attachment],
      ["card", "card_message_id", b.card],
      ["saved_file", "saved_file_id", unindexed],
    ]) {
      await expect(
        asApp(A, ANA, () =>
          q(
            `insert into app.search_documents(organization_id, source_kind, ${col}, owner_user_id,conversation_id,source_version,title,body)
        values ($1,$2,$3,$4,$5,1,'Title','x')`,
            [A, kind, source, kind === "saved_file" ? ANA : null, kind === "saved_file" ? null : a.conv],
          ),
        ),
      ).rejects.toMatchObject({ code: "23503" });
    }
    await expect(
      asApp(A, MIA, () =>
        q("update app.search_chunks set owner_user_id=null where memory_file_id=$1", [a.memory]),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      asApp(A, MIA, () => q("update app.search_documents set owner_user_id=null where id=$1", [savedDoc])),
    ).rejects.toMatchObject({ code: "23514" });
  });
  it("rejects late writes after edits and never returns an owner for a deleted personal source", async () => {
    for (const stmt of [
      "update app.search_documents set source_version=1 where id=$1",
      "update app.search_chunks set source_version=1 where document_id=$1",
    ])
      await expect(asApp(A, MIA, () => q(stmt, [savedDoc]))).rejects.toMatchObject({ code: "23503" });
    await asApp(A, MIA, async () => {
      await q("delete from app.saved_files where id=$1", [a.saved]);
      await q("update app.memory_files set deleted_at=now() where id=$1", [a.memory]);
      await q("select set_config('app.user_id','',true)");
      for (const [kind, id] of [
        ["saved_file", a.saved],
        ["document", savedDoc],
        ["memory_file", a.memory],
      ]) {
        expect((await q(owner, [A, kind, id])).rows).toEqual([{ owner: null }]);
      }
    });
    await expect(
      asApp(A, MIA, async () => {
        await q(
          "insert into app.message_versions(organization_id,message_id,version,kind,body,edited_by_kind) values ($1,$2,1,'edit','old','user')",
          [A, a.msg],
        );
        await q("update app.messages set body='edited',edited_at=now() where id=$1", [a.msg]);
        await q(addChunk, [A, "message", a.msg, null, null, a.conv, null, null, 1, MODEL, "late"]);
      }),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      asApp(A, MIA, async () => {
        await q("update app.memory_files set deleted_at=now() where id=$1", [a.memory]);
        await q(addChunk, [A, "memory_file", null, null, a.memory, null, a.scope, MIA, 5, MODEL, "late"]);
      }),
    ).rejects.toMatchObject({ code: "23503" });
  });
  it("generates and indexes document tsvectors over the title and unaccented body", async () => {
    await asApp(A, ANA, async () => {
      expect(
        (
          await q(
            "select id from app.search_documents where search_tsv @@ plainto_tsquery('app.ocw_simple','costes contratacion')",
          )
        ).rows,
      ).toEqual([{ id: attachmentDoc }]);
      expect(
        (
          await q(
            "select id from app.search_documents where search_tsv @@ plainto_tsquery('app.ocw_en','chair')",
          )
        ).rows,
      ).toEqual([{ id: cardDoc }]);
      const { rows } = await q(
        "select indexdef from pg_indexes where schemaname='app' and indexname='search_documents_tsv_idx'",
      );
      expect(rows[0].indexdef).toMatch(/USING gin \(search_tsv\)/i);
    });
  });
  it("editing a message's text deletes its chunks in the same transaction", async () => {
    await asApp(A, ANA, async () => {
      await q("update app.messages set reply_count=reply_count+1 where id=$1", [a.msg]);
      expect((await q("select id from app.search_chunks where message_id=$1", [a.msg])).rowCount).toBe(1);
      await q("update app.messages set body='different' where id=$1", [a.msg]);
      expect((await q("select id from app.search_chunks where message_id=$1", [a.msg])).rowCount).toBe(0);
      expect(
        (await q("select id from app.search_documents where attachment_id=$1", [a.attachment])).rowCount,
      ).toBe(1);
    });
  });
  it("deleting an attachment cascades its document and chunks", async () => {
    for (const change of [
      "delete from app.attachments",
      "update app.attachments set status='deleted'",
      "update app.attachments set deleted_at=now()",
      "update app.attachments set message_id=null",
    ]) {
      await asApp(A, ANA, async () => {
        await q(`${change} where id=$1`, [a.attachment]);
        expect((await q("select id from app.search_documents where id=$1", [attachmentDoc])).rowCount).toBe(
          0,
        );
        expect(
          (await q("select id from app.search_chunks where document_id=$1", [attachmentDoc])).rowCount,
        ).toBe(0);
        await q("select set_config('app.user_id','',true)");
        const todo = (await q(batch, [A, MODEL, null, 20])).rows;
        expect(todo).toEqual([
          { kind: "message", id: a.card, source_version: 1, cursor: `message:${a.card}` },
        ]);
      });
    }
  });
  it("forgets card fields, saved content, private memory and deleted roots without relying on a worker", async () => {
    for (const [stmt, id, doc] of [
      ["update app.board_cards set fields='{\"n\":1}' where message_id=$1", a.card, cardDoc],
      ["update app.board_cards set version=version+1 where message_id=$1", a.card, cardDoc],
      ["update app.messages set deleted_at=now() where id=$1", a.card, cardDoc],
      ["update app.messages set deleted_at=now() where id=$1", a.msg, attachmentDoc],
      ["update app.saved_files set version=version+1 where id=$1", a.saved, savedDoc],
      ["delete from app.saved_files where id=$1", a.saved, savedDoc],
    ] as const) {
      await asApp(A, MIA, async () => {
        await q(stmt, [id]);
        expect((await q("select id from app.search_documents where id=$1", [doc])).rowCount).toBe(0);
        expect((await q("select id from app.search_chunks where document_id=$1", [doc])).rowCount).toBe(0);
      });
    }
    for (const set of ["deleted_at=now()", "content='edit'", "version=version+1", "path='renamed.md'"])
      await asApp(A, MIA, async () => {
        await q(`update app.memory_files set ${set} where id=$1`, [a.memory]);
        expect(
          (await q("select id from app.search_chunks where memory_file_id=$1", [a.memory])).rowCount,
        ).toBe(0);
      });
  });
});

it("checks the committed message version after a concurrent edit releases the parent lock", async () => {
  const id = randomUUID();
  await db.query(
    "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,body) values ($1,$2,$3,8,'user','old')",
    [id, A, a.other],
  );
  const writer = (await q("select pg_backend_pid() as pid")).rows[0].pid;
  await db.query("begin");
  await db.query(
    "insert into app.message_versions(organization_id,message_id,version,kind,body,edited_by_kind) values ($1,$2,1,'edit','old','user')",
    [A, id],
  );
  await db.query("update app.messages set body='new',edited_at=now() where id=$1", [id]);
  const late = asApp(A, MIA, () =>
    q(addChunk, [A, "message", id, null, null, a.other, null, null, 1, MODEL, "old"]),
  ).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await vi.waitFor(
      async () => {
        const blocked = await db.query("select pg_backend_pid() = any(pg_blocking_pids($1)) as waiting", [
          writer,
        ]);
        expect(blocked.rows[0].waiting).toBe(true);
      },
      { timeout: 5000 },
    );
  } finally {
    await db.query("commit");
  }
  expect(await late).toMatchObject({ code: "23503" });
});

// Allow the same time as a database setup hook for building a real 6,000-row HNSW graph on a shared host.
it("with SET LOCAL hnsw.iterative_scan = relaxed_order and hnsw.ef_search = 100 a 1 %-selective uuid[] filter returns 50 rows and never a canary row (S-2)", {
  timeout: 180_000,
}, async () => {
  // Deterministic, distinct vectors. The optional model's unused dimensions are zero-padded.
  const otherMsg = randomUUID();
  await db.query(
    "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values ($1,$2,$3,1,'user',$4,'zqprivado')",
    [otherMsg, A, a.other, MIA],
  );
  await db.query(
    `insert into app.search_chunks(organization_id, source_kind, message_id, conversation_id, source_version, chunk_no, model_id, embedding, text)
    select $1,'message',case when n%100=0 then $2::uuid else $3::uuid end,
           case when n%100=0 then $4::uuid else $5::uuid end, 1,n,'selective',
           (array[sin(n),cos(n),sin(n*0.7),cos(n*0.33),sin(n*0.13),cos(n*0.19)]::real[] || array_fill(0::real,array[1018]))::halfvec,
           case when n%100=0 then 'permitted' else 'zqprivado' end
      from generate_series(1,6000) n`,
    [A, a.msg, otherMsg, a.conv, a.other],
  );
  await tenant.withTenant({ organizationId: A, userId: ANA }, async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
    await tx.execute(sql`set local hnsw.ef_search = 100`);
    // Avoid a cheap exact sort over this small fixture, so the iterative path is really exercised.
    await tx.execute(sql`set local enable_seqscan = off`);
    await tx.execute(sql`set local enable_sort = off`);
    const query = sql`select text,conversation_id from app.search_chunks
      where model_id='selective' and conversation_id=any(array[${a.conv}]::uuid[])
      order by embedding <=> (array[1::real] || array_fill(0::real,array[1023]))::halfvec limit 50`;
    const plan = await tx.execute(sql`explain (costs off) ${query}`);
    expect(JSON.stringify(plan.rows)).toContain("search_chunks_hnsw");
    const { rows } = await tx.execute(query);
    expect(rows).toHaveLength(50);
    for (const row of rows) expect(row).toEqual({ text: "permitted", conversation_id: a.conv });
  });
});
