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
it("binds the journal base, archives all old bytes and rolls the batch back on a late write refusal", async () => {
  const { deps, enroll, night } = growthContext(s);
  const initial = `## 2025-W25\r\n${"A".repeat(262130)}`;
  const log = await ok(
    s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
      path: "weekly-log.md",
      content: initial,
    }),
  );
  await enroll();
  await s.post("Give me the next step.");
  const fire = async (day: number) => {
    const run = await night();
    const sent = await dispatchGrowth(deps, run, reviewRecipe("private"), {
      now: () => new Date(Date.now() + 86400_000 * day),
    });
    if (!sent.ok) throw Error(sent.reason);
    return () => applyPersonalReview(deps, run, sent);
  };
  const first = await fire(0);
  await ok(
    s.ana.request("PUT", `/api/v1/memory/files/${log.id}`, { expectedVersion: 1, content: `${initial}!` }),
  );
  expect(await first()).toMatchObject({ ok: false, reason: "source_changed" });
  const next = await fire(1);
  await s.su.query(`create function app.growth_test_deny_journal() returns trigger language plpgsql as $$ begin
 if new.path='weekly-log.md' then raise exception 'journal changed';end if;return new;end $$;
 create trigger reject_journal before update on app.memory_files for each row execute function app.growth_test_deny_journal()`);
  await expect(next()).rejects.toThrow();
  const count = async () =>
    (
      await s.su.query(
        "select count(*)::int n from app.memory_files where scope_id=$1 and (lower(path)='memory.md' or path like 'topics/%')",
        [s.ids.anaScope],
      )
    ).rows[0].n;
  expect(await count()).toBe(0);
  await s.su.query("alter table app.memory_files disable trigger reject_journal");
  expect(await (await fire(2))()).toMatchObject({ ok: true });
  expect(await count()).toBe(2);
  const saved = await s.su.query(
    "select path,content from app.memory_files where scope_id=$1 and path like 'topics/weekly-log-%'",
    [s.ids.anaScope],
  );
  expect(saved.rows.map((r) => r.content === `${initial}!`)).toEqual([true]);
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${log.id}`))).content).toMatch(
    /^## \d{4}-W\d{2}/u,
  );
});
