import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { dispatchGrowth } from "./dispatch";
import { applyPersonalReview } from "./personal";
import { reviewRecipe } from "./review-request";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("applies the exact add, correction and retirement once with one attributed journal and no source copies", async () => {
  const { deps, enroll, night } = growthContext(s);
  const initial = `# Memory\n\n- Meet on Wednesday.\n- Obsolete\n${"A line of context. ".repeat(30)}\n`;
  const root = await ok(
    s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
      path: "Memory.md",
      content: initial,
    }),
  );
  await enroll();
  await s.post("Use the revised calendar this week. [[growth:edit]]");
  const run = await night();
  const sent = await dispatchGrowth(deps, run, reviewRecipe("private"));
  if (!sent.ok) throw Error(sent.reason);
  const apply = () => applyPersonalReview(deps, run, sent);
  expect(await apply()).toMatchObject({ ok: true });
  expect((await apply()).ok).toBe(false);
  expect(s.requests("private")).toHaveLength(1);
  const res = await ok(s.ana.request("GET", `/api/v1/memory/files/${root.id}`));
  expect(res.version).toBe(2);
  expect(res.content).toBe(
    initial.replace("Wednesday", "Thursday").replace("- Obsolete\n", "") +
      "- Lead with the next step in a project update.\n",
  );
  const rows = await s.su.query(
    `select f.path,r.author_kind,r.author_id,r.on_behalf_of_user_id,r.content
 from app.memory_files f join app.memory_file_revisions r on r.file_id=f.id and r.version=f.version
 where f.scope_id=$1 and lower(f.path) in ('memory.md','weekly-log.md') order by f.path`,
    [s.ids.anaScope],
  );
  expect(rows.rows).toHaveLength(2);
  for (const r of rows.rows)
    expect(r).toMatchObject({ author_kind: "agent", author_id: s.nova, on_behalf_of_user_id: s.anaId });
  expect(rows.rows[1].content).toMatch(/^## \d{4}-W\d{2}\n- \d{4}-\d{2}-\d{2} · Reviewed[^\n]+\n$/u);
  const next = await night();
  const reply = await dispatchGrowth(deps, next, reviewRecipe("private"), {
    now: () => new Date(Date.now() + 86400_000),
  });
  if (!reply.ok) throw Error(reply.reason);
  expect(JSON.stringify(reply.data.input)).not.toContain("Lead with the next step");
  await ok(
    s.ana.request("PUT", `/api/v1/memory/files/${root.id}`, {
      expectedVersion: 2,
      content: "A newer manual edit",
    }),
  );
  expect(await applyPersonalReview(deps, next, reply)).toMatchObject({ ok: false, reason: "source_changed" });
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${root.id}`))).content).toBe(
    "A newer manual edit",
  );
  expect(
    (
      await s.su.query("select version from app.memory_files where scope_id=$1 and path='weekly-log.md'", [
        s.ids.anaScope,
      ])
    ).rows,
  ).toEqual([{ version: 1 }]);
});
