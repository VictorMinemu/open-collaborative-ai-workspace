import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { fails, type Json, ok, type SkillsStack, startSkillsStack } from "../../testing-skills";

/**
 * Mini apps made by talking (ADR-0173) over the API, on real PostgreSQL. Ana owns the apps; Mia is a colleague in Sales;
 * Sam administers the company; Leo administers another one.
 */

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});

const page = (code = "") => `<h1>Tracker</h1><ul id="list"></ul>\n<script>${code}</script>`;
const issues = (more: Json = {}) => ({
  key: "issues",
  label: "Issues",
  fields: [
    { key: "title", label: "Title", type: "text", required: true },
    { key: "priority", label: "Priority", type: "choice", choices: ["low", "medium", "high"] },
    { key: "points", label: "Points", type: "number" },
    { key: "tags", label: "Tags", type: "choices", choices: ["web", "mobile"] },
    { key: "seen", label: "Seen", type: "datetime" },
  ],
  ...more,
});
const draft = (more: Json = {}) => ({ name: "Tracker", html: page(), collections: [issues()], ...more });
const make = async (as: TestClient, more: Json = {}) => ok(as.request("POST", "/api/v1/apps", draft(more)));
const at = (id: string, rest = "") => `/api/v1/apps/${id}${rest}`;
const add = (as: TestClient, id: string, values: Json, more: Json = {}) =>
  as.request("POST", at(id, "/rows"), { collection: "issues", values, ...more });
const query = (as: TestClient, id: string, more: Json = {}) =>
  as.request("POST", at(id, "/query"), { collection: "issues", ...more });
const titles = async (as: TestClient, id: string, more: Json = {}) =>
  ((await ok(query(as, id, more))).rows as Json[]).map((r) => r.values.title);
const save = (as: TestClient, id: string, more: Json = {}) =>
  as.request("POST", at(id, "/versions"), draft(more));
/** Sharing has its own routes in part 2; until then the row is written as they will write it. */
const share = (appId: string, kind: string, target: string, role: string) =>
  s.su.query(
    "insert into app.app_shares(organization_id,app_id,target_kind,target_id,role,granted_by) values($1,$2,$3,$4,$5,$6)",
    [s.orgA, appId, kind, target, role, s.anaId],
  );

describe("a private app", () => {
  it("is made, listed, opened and used by its owner on an installation with no viewer origin", async () => {
    const { appId, number } = await make(s.ana, { icon: "🐞", description: "What to fix" });
    expect(number).toBe(1);
    const list = await ok(s.ana.request("GET", "/api/v1/apps"));
    expect(list.canCreate).toBe(true);
    expect(list.apps.find((a: Json) => a.id === appId)).toMatchObject({
      name: "Tracker",
      icon: "🐞",
      role: "owner",
      reach: "private",
      rows: 0,
      owner: { id: s.anaId },
    });
    const { row } = await ok(add(s.ana, appId, { title: "Slow page", points: 3 }));
    expect(row).toMatchObject({
      version: 1,
      author: s.anaId,
      canChange: true,
      values: { title: "Slow page" },
    });
    expect((await ok(s.ana.request("GET", at(appId)))).app.rows).toBe(1);
  });

  it("does not exist for a colleague or another company, and an administrator sees only that it exists", async () => {
    const { appId } = await make(s.ana, { description: "Secret plan" });
    const { row } = await ok(add(s.ana, appId, { title: "Only mine" }));
    for (const other of [s.mia, s.leo, s.sam]) {
      await fails(other.request("GET", at(appId)), 404, "app_not_found");
      await fails(other.request("POST", at(appId, "/open")), 404, "app_not_found");
      await fails(query(other, appId), 404, "app_not_found");
      await fails(add(other, appId, { title: "x" }), 404, "app_not_found");
      await fails(
        other.request("PATCH", at(appId, `/rows/${row.id}`), { version: 1, values: { title: "x" } }),
        404,
      );
      await fails(save(other, appId), 404, "app_not_found");
      await fails(other.request("POST", at(appId, "/delete")), 404, "app_not_found");
    }
    const seen = async (as: TestClient) =>
      ((await ok(as.request("GET", "/api/v1/apps"))).apps as Json[]).find((a) => a.id === appId);
    expect(await seen(s.mia)).toBeUndefined();
    expect(await seen(s.leo)).toBeUndefined();
    expect(await seen(s.sam)).toMatchObject({ role: null, description: "", rows: 0, reach: "private" });
  });

  it("is deleted and brought back by its owner", async () => {
    const { appId } = await make(s.ana);
    await ok(s.ana.request("POST", at(appId, "/delete")));
    await fails(s.ana.request("GET", at(appId)), 404, "app_not_found");
    const deleted = async (as: TestClient) =>
      ((await ok(as.request("GET", "/api/v1/apps?deleted=true"))).apps as Json[]).map((a) => a.id);
    expect(await deleted(s.ana)).toContain(appId);
    expect(await deleted(s.sam)).not.toContain(appId);
    await ok(s.ana.request("POST", at(appId, "/undelete")));
    expect(await deleted(s.ana)).not.toContain(appId);
    await ok(s.ana.request("GET", at(appId)));
  });
});

describe("saving", () => {
  it("stores nothing when the page cannot run and says where", async () => {
    const before = (await s.su.query("select count(*)::int n from app.apps")).rows[0].n;
    const refused = await fails(
      s.ana.request("POST", "/api/v1/apps", draft({ html: page("\nconst a = ;") })),
      422,
      "app_invalid",
    );
    expect(refused.error.details.problems[0]).toMatch(/^Line 3: Unexpected token/);
    expect((await s.su.query("select count(*)::int n from app.apps")).rows[0].n).toBe(before);
  });

  it("adds versions, keeps rows across them and goes back without losing anything", async () => {
    const { appId, versionId } = await make(s.ana);
    await ok(add(s.ana, appId, { title: "Kept", points: 5 }));
    const lean = issues({ fields: [{ key: "title", label: "Title", type: "text" }] });
    const second = await ok(save(s.ana, appId, { collections: [lean], note: "Without points" }));
    expect(second.number).toBe(2);
    expect((await ok(query(s.ana, appId))).rows[0].values).toEqual({ title: "Kept" });
    // What is no longer shown cannot be guessed by searching for it either.
    expect(await titles(s.ana, appId, { search: "5" })).toEqual([]);
    const back = await ok(s.ana.request("POST", at(appId, `/versions/${versionId}/restore`)));
    expect(back.number).toBe(3);
    expect((await ok(query(s.ana, appId))).rows[0].values).toEqual({ title: "Kept", points: 5 });
    expect(await titles(s.ana, appId, { search: "5" })).toEqual(["Kept"]);
    const { versions } = await ok(s.ana.request("GET", at(appId, "/versions")));
    expect(versions.map((v: Json) => [v.number, v.note, v.current])).toEqual([
      [3, "Back to version 1", true],
      [2, "Without points", false],
      [1, "", false],
    ]);
  });

  it("refuses to save over a version somebody else made meanwhile", async () => {
    const { appId, versionId } = await make(s.ana);
    await ok(save(s.ana, appId, { baseVersionId: versionId }));
    await fails(save(s.ana, appId, { baseVersionId: versionId }), 409, "app_changed");
  });

  it("never opens a private collection to more people", async () => {
    const { appId } = await make(s.ana, { collections: [issues({ sees: "author" })] });
    const refused = await fails(save(s.ana, appId), 422, "app_invalid");
    expect(refused.error.message).toContain("cannot be opened to more people");
    await ok(save(s.ana, appId, { collections: [issues({ sees: "author", changes: "author" })] }));
  });
});

describe("rows", () => {
  it("names every problem of a bad row", async () => {
    const { appId } = await make(s.ana);
    const refused = await fails(add(s.ana, appId, { points: "many", nope: 1 }), 422, "app_invalid");
    expect(refused.error.details.problems).toHaveLength(3);
    await fails(s.ana.request("POST", at(appId, "/rows"), { collection: "tasks", values: {} }), 422);
  });

  it("adds a repeated request once and gives two writers one success", async () => {
    const { appId } = await make(s.ana);
    const id = randomUUID();
    await ok(add(s.ana, appId, { title: "Once" }, { id }));
    await ok(add(s.ana, appId, { title: "Once" }, { id }));
    expect(await titles(s.ana, appId)).toEqual(["Once"]);
    const change = (title: string) =>
      s.ana.request("PATCH", at(appId, `/rows/${id}`), { version: 1, values: { title } });
    const results = await Promise.all([change("A"), change("B")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("removes a row and brings it back", async () => {
    const { appId } = await make(s.ana);
    const { row } = await ok(add(s.ana, appId, { title: "Oops" }));
    const gone = await ok(s.ana.request("POST", at(appId, `/rows/${row.id}/remove`), { version: 1 }));
    expect(await titles(s.ana, appId)).toEqual([]);
    expect((await ok(s.ana.request("GET", at(appId)))).app.rows).toBe(0);
    await ok(s.ana.request("POST", at(appId, `/rows/${row.id}/restore`), { version: gone.row.version }));
    expect(await titles(s.ana, appId)).toEqual(["Oops"]);
  });

  it("filters, searches, sorts and counts by the declared types", async () => {
    const { appId } = await make(s.ana);
    for (const values of [
      { title: "Alpha 100%", priority: "high", points: 10, tags: ["web"], seen: "2027-01-02T10:00:00+02:00" },
      { title: "Beta", priority: "low", points: 9, tags: ["web", "mobile"], seen: "2027-01-02T09:00:00Z" },
      { title: "Gamma", priority: "medium", points: 100 },
    ])
      await ok(add(s.ana, appId, values));
    const where = (field: string, op: string, value?: unknown) => ({ where: [{ field, op, value }] });
    const sort = (field: string, dir = "asc") => ({ sort: [{ field, dir }] });
    expect(await titles(s.ana, appId, sort("points"))).toEqual(["Beta", "Alpha 100%", "Gamma"]);
    expect(await titles(s.ana, appId, sort("priority", "desc"))).toEqual(["Alpha 100%", "Gamma", "Beta"]);
    expect(await titles(s.ana, appId, where("points", "gte", 10))).toHaveLength(2);
    expect(await titles(s.ana, appId, where("tags", "eq", "mobile"))).toEqual(["Beta"]);
    expect(await titles(s.ana, appId, where("tags", "empty"))).toEqual(["Gamma"]);
    expect(await titles(s.ana, appId, where("priority", "in", ["low", "high"]))).toHaveLength(2);
    expect(await titles(s.ana, appId, where("title", "contains", "0%"))).toEqual(["Alpha 100%"]);
    // 10:00+02:00 is before 09:00Z.
    expect(await titles(s.ana, appId, where("seen", "lt", "2027-01-02T08:30:00Z"))).toEqual(["Alpha 100%"]);
    expect(await titles(s.ana, appId, where("created_at", "gt", "2020-01-01T00:00:00Z"))).toHaveLength(3);
    expect(await titles(s.ana, appId, where("author", "eq", s.anaId))).toHaveLength(3);
    expect(await titles(s.ana, appId, { search: "gam" })).toEqual(["Gamma"]);
    const paged = await ok(query(s.ana, appId, { ...sort("points"), limit: 1, offset: 1 }));
    expect(paged).toMatchObject({ total: 3, people: [{ id: s.anaId }] });
    await fails(query(s.ana, appId, where("points", "eq", "ten")), 422);
    await fails(query(s.ana, appId, sort("values'; drop table app.app_rows; --")), 422);
    const summary = await ok(
      s.ana.request("POST", at(appId, "/summary"), { collection: "issues", by: "tags", sum: "points" }),
    );
    expect(summary.groups).toEqual([
      { key: "web", count: 2, sum: 19 },
      { key: "mobile", count: 1, sum: 9 },
      { key: null, count: 1, sum: 100 },
    ]);
  });
});

describe("a full app", () => {
  it("answers a filtered, sorted page of 50,000 rows quickly and refuses one more", async () => {
    const { appId } = await make(s.ana);
    await share(appId, "person", s.miaId, "use");
    // In parts: the trigger that counts rows touches one row each time, which one long transaction makes slow.
    for (let from = 1; from <= 50_000; from += 1000)
      await s.su.query(
        `insert into app.app_rows(organization_id,app_id,collection,author_id,updated_by,values)
         select $1,$2,'issues',$3,$3,jsonb_build_object('title','Row '||i,'points',i%1000,'priority',(array['low','medium','high'])[1+i%3])
           from generate_series($4::int,$4::int+999) i`,
        [s.orgA, appId, s.anaId, from],
      );
    await s.su.query("analyze app.app_rows");
    const wanted = {
      where: [{ field: "points", op: "gte", value: 500 }],
      sort: [{ field: "priority", dir: "desc" }, { field: "points" }],
      search: "row 4",
    };
    await query(s.mia, appId, wanted);
    const began = performance.now();
    const page = await ok(query(s.mia, appId, wanted));
    const took = performance.now() - began;
    expect(page.rows).toHaveLength(100);
    console.info(`50,000 rows: ${Math.round(took)} ms`);
    // Generous for a busy machine; about 150 ms alone.
    expect(took).toBeLessThan(1500);
    const full = await fails(add(s.ana, appId, { title: "One more" }), 409, "app_limit");
    expect(full.error.message).toContain("50,000 rows");
  }, 180_000);
});

describe("who reads and writes a shared app", () => {
  it("gives view, use and edit exactly their rights", async () => {
    const { appId } = await make(s.ana);
    const { row } = await ok(add(s.ana, appId, { title: "Shared" }));
    await share(appId, "person", s.miaId, "view");
    expect(await titles(s.mia, appId)).toEqual(["Shared"]);
    await fails(add(s.mia, appId, { title: "x" }), 403, "app_read_only");
    await fails(save(s.mia, appId), 403, "app_read_only");
    await fails(s.mia.request("GET", at(appId, "/versions")), 403, "app_read_only");
    await s.su.query("update app.app_shares set role='use' where app_id=$1", [appId]);
    await ok(
      s.mia.request("PATCH", at(appId, `/rows/${row.id}`), { version: 1, values: { title: "Mine too" } }),
    );
    await fails(save(s.mia, appId), 403, "app_read_only");
    await s.su.query("update app.app_shares set role='edit' where app_id=$1", [appId]);
    await ok(save(s.mia, appId));
    await fails(s.mia.request("POST", at(appId, "/delete")), 404, "app_not_found");
    await s.su.query("delete from app.app_shares where app_id=$1", [appId]);
    await fails(query(s.mia, appId), 404, "app_not_found");
  });

  it("shares with a team and stops when the person leaves it", async () => {
    const { appId } = await make(s.ana);
    await share(appId, "team", s.sales, "use");
    await ok(query(s.mia, appId));
    await fails(query(s.sam, appId), 404);
    const left = await s.su.query(
      "delete from app.unit_memberships where unit_id=$1 and user_id=$2 returning *",
      [s.sales, s.miaId],
    );
    await fails(query(s.mia, appId), 404);
    const cols = Object.keys(left.rows[0]);
    await s.su.query(
      `insert into app.unit_memberships(${cols.join(",")}) values(${cols.map((_, i) => `$${i + 1}`).join(",")})`,
      Object.values(left.rows[0]),
    );
  });

  it.each([
    ["author", 1, 1, 403],
    ["author_and_editors", 2, 1, 200],
  ])("keeps rows only their %s may see from the others", async (sees, forOwner, forMia, ownerChange) => {
    const { appId } = await make(s.ana, { collections: [issues({ sees, changes: "author_and_editors" })] });
    await share(appId, "person", s.miaId, "use");
    await ok(add(s.ana, appId, { title: "Ana's" }));
    const { row } = await ok(add(s.mia, appId, { title: "Mia's" }));
    expect(await titles(s.ana, appId)).toHaveLength(forOwner);
    expect(await titles(s.mia, appId)).toHaveLength(forMia);
    const change = await s.ana.request("PATCH", at(appId, `/rows/${row.id}`), {
      version: 1,
      values: { points: 1 },
    });
    expect(change.status).toBe(ownerChange === 200 ? 200 : 404);
  });

  it("holds the same rules for the database role, whatever the API asked", async () => {
    const { appId } = await make(s.ana, { collections: [issues({ sees: "author", changes: "author" })] });
    await share(appId, "person", s.miaId, "use");
    await ok(add(s.mia, appId, { title: "Mia's" }));
    const { rows: found } = await s.su.query("select id from app.app_rows where app_id=$1", [appId]);
    const as = (userId: string, organizationId: string, text: string, values: unknown[]) =>
      s.stack.built.core.db
        .withTenant({ organizationId, userId }, async (tx) => {
          const { sql } = await import("drizzle-orm");
          const parts = text.split("?");
          const statement = sql.join(
            parts.flatMap((p, i) => (i < values.length ? [sql.raw(p), sql`${values[i]}`] : [sql.raw(p)])),
          );
          return (await tx.execute(statement)).rowCount;
        })
        .catch((error: { cause?: { code?: string } }) => error.cause?.code);
    const count = "select 1 from app.app_rows where app_id=?::uuid";
    expect(await as(s.miaId, s.orgA, count, [appId])).toBe(1);
    expect(await as(s.anaId, s.orgA, count, [appId])).toBe(0);
    expect(await as(s.samId, s.orgA, count, [appId])).toBe(0);
    expect(await as(s.leoId, s.orgB, count, [appId])).toBe(0);
    expect(
      await as(s.samId, s.orgA, "select source from app.app_versions where app_id=?::uuid", [appId]),
    ).toBe(0);
    const steal =
      'update app.app_rows set version=version+1,updated_by=?::uuid,values=\'{"title":"x"}\' where id=?::uuid';
    expect(await as(s.anaId, s.orgA, steal, [s.anaId, found[0].id])).toBe(0);
    // An administrator cannot give themselves an app, and nobody shares somebody else's.
    const grant =
      "insert into app.app_shares(organization_id,app_id,target_kind,target_id,role,granted_by) values(?::uuid,?::uuid,?,?::uuid,'use',?::uuid)";
    for (const who of [s.samId, s.miaId])
      expect(await as(who, s.orgA, grant, [s.orgA, appId, "person", who, who])).toBe("42501");
    // The owner alone cannot reach the whole company.
    expect(await as(s.anaId, s.orgA, grant, [s.orgA, appId, "organization", s.orgA, s.anaId])).toBe("42501");
    const forge =
      "insert into app.app_rows(organization_id,app_id,collection,author_id,updated_by,values) values(?::uuid,?::uuid,'issues',?::uuid,?::uuid,'{}')";
    expect(await as(s.miaId, s.orgA, forge, [s.orgA, appId, s.anaId, s.anaId])).toBe("42501");
  });
});

describe("the frame", () => {
  const frame = async (url: string, headers: Record<string, string> = { "sec-fetch-dest": "iframe" }) => {
    const { pathname, search } = new URL(url);
    const res = await fetch(s.stack.baseUrl + pathname + search, { headers });
    return {
      status: res.status,
      csp: res.headers.get("content-security-policy") ?? "",
      text: await res.text(),
    };
  };

  it("opens only with its token, only in a frame and only while the person may see the app", async () => {
    const { appId } = await make(s.ana);
    await share(appId, "person", s.miaId, "view");
    const opened = await ok(s.mia.request("POST", at(appId, "/open")));
    expect(opened).toMatchObject({ role: "view", me: { id: s.miaId } });
    const good = await frame(opened.url);
    expect(good.status).toBe(200);
    expect(good.csp).toContain("sandbox allow-scripts; default-src 'none'");
    expect(good.csp).toContain(`frame-ancestors ${new URL(s.stack.env.OCW_PUBLIC_WEB_URL).origin}`);
    expect(good.text).toContain("Tracker");
    const refused = [
      await frame(opened.url, {}),
      await frame(opened.url, { "sec-fetch-dest": "document" }),
      await frame(`${opened.url}x`),
      await frame(opened.url.replace(/\?.*/, "")),
    ];
    for (const r of refused) {
      expect(r.status).toBe(404);
      expect(r.text).not.toContain("Tracker");
      expect(r.csp).toContain("frame-ancestors 'none'");
    }
    await s.su.query("delete from app.app_shares where app_id=$1", [appId]);
    expect((await frame(opened.url)).status).toBe(404);
  });

  it("keeps what broke for the next change and forgets it after one", async () => {
    const { appId, versionId } = await make(s.ana);
    const report = { versionId, message: "TypeError: rows is undefined", line: 4 };
    await ok(s.ana.request("POST", at(appId, "/problems"), report));
    await ok(s.ana.request("POST", at(appId, "/problems"), report));
    const problems = async () =>
      (await s.su.query("select problems from app.apps where id=$1", [appId])).rows[0].problems;
    expect(await problems()).toEqual([{ message: report.message, line: 4 }]);
    await ok(save(s.ana, appId));
    await ok(s.ana.request("POST", at(appId, "/problems"), report));
    expect(await problems()).toEqual([]);
  });
});
