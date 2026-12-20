import { memoryGrowthSuggestions } from "@ocw/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { growthDigest, loadGrowthEvidence, saveEvidence, verifyEvidence } from "./evidence";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("reads just the current authorized sent revision, with no agent, pasted, tainted or tool data", async () => {
  const { enroll, asOwner, night, deps } = growthContext(s);
  const older = await s.post("Earlier");
  await s.post("Before enrollment");
  await enroll({ style: true });
  await ok(
    s.ana.request("PATCH", `/api/v1/messages/${older}`, {
      body: "Restated",
      learningInput: { kind: "typed" },
    }),
  );
  await s.post("Invitation limited to colleagues");
  const dm = await s.post("Directly written", { conv: s.conv.dm });
  const dirty = await s.post("Contaminated", { conv: s.conv.agent });
  await s.su.query(
    "update app.agent_turns set done_at=now(),tainted=(message_id=$1) where message_id in ($1,$2)",
    [dirty, dm],
  );
  const withContext = await s.post("Summarize attached work", {
    conv: s.conv.dm,
    fields: { contextRefs: [{ kind: "channel", conversationId: s.conv.ventas }] },
  });
  await s.su.query("update app.agent_turns set done_at=now() where message_id=$1", [withContext]);
  const marker = await s.su.query("select learning_input from app.messages where id=$1", [withContext]);
  expect(marker.rows).toEqual([{ learning_input: "excluded" }]);
  // Independent of the hint at entry, the evidence scan must skip even a legacy misclassified reference.
  const legacy = await s.post("Summarize older work", { conv: s.conv.dm });
  await s.su.query("update app.agent_turns set done_at=now() where message_id=$1", [legacy]);
  await s.su.query(
    `insert into app.message_context_refs (organization_id, message_id, author_user_id, ordinal, kind, conversation_id)
     values ($1, $2, $3, 1, 'channel', $4)`,
    [s.orgA, legacy, s.anaId, s.conv.ventas],
  );
  const pending = await s.post("Still running", { conv: s.conv.dm });
  await s.post("I pasted", { fields: { learningInput: { kind: "excluded" } } });
  await s.post("Forward me to nobody@example.com");
  await s.post("> someone else's text");
  const gone = await s.post("Withdrawn");
  await ok(s.ana.request("DELETE", `/api/v1/messages/${gone}`));
  await ok(
    s.mia.request("POST", `/api/v1/conversations/${s.conv.ventas}/messages`, {
      body: "Alien",
      learningInput: { kind: "typed" },
    }),
  );
  const run = await night();
  await s.post("After the window");
  const pack = await asOwner((tx) => loadGrowthEvidence(tx, deps, run, "style"));
  expect(pack?.sources.map((r) => r.text).sort()).toEqual([
    "Directly written",
    "Invitation limited to colleagues",
    "Restated",
  ]);
  expect(pack?.targets).toEqual([]);
  expect(pack?.sources.find((r) => r.messageId === older)?.revision).toBe(2);
  expect(pack?.sources.some((r) => r.messageId === pending)).toBe(false);
  const source = pack!.sources.find((r) => r.messageId === dm)!;
  expect(await asOwner((tx) => verifyEvidence(tx, deps, run, "style", [source]))).toBe(true);
  const proof = await asOwner(async (tx) => {
    const receipt = await saveEvidence(tx, run, "style", [source]);
    const [item] = await tx
      .insert(memoryGrowthSuggestions)
      .values({
        organizationId: s.orgA,
        agentId: s.nova,
        ownerUserId: s.anaId,
        runId: run.id,
        action: "style",
        dedupeKey: growthDigest([source.messageId]),
        digest: growthDigest(["short"]),
        payload: { style: "short" },
        evidenceIds: receipt.map((r) => r.id),
      })
      .returning();
    return { ownerUserId: s.anaId, action: "style" as const, suggestionId: item!.id };
  });
  const authorized = () => asOwner((tx) => deps.core.growthGuard!.verify(tx, proof, true));
  expect(await authorized()).toBe(true);
  expect(
    await deps.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      deps.core.growthGuard!.verify(tx, proof, false),
    ),
  ).toBe(false);
  await s.su.query("update app.agent_turns set tainted=true where message_id=$1", [dm]);
  expect(await asOwner((tx) => verifyEvidence(tx, deps, run, "style", [source]))).toBe(false);
  expect(await authorized()).toBe(false);
  for (const [organizationId, userId] of [
    [s.orgA, s.samId],
    [s.orgB, s.leoId],
  ] as const)
    expect(
      await deps.core.db.withTenant({ organizationId, userId }, (tx) =>
        loadGrowthEvidence(tx, deps, run, "private"),
      ),
    ).toBeNull();
});
it("uses authorized plain anchors only and never a reviewed import, journal or agent output", async () => {
  const { asOwner, night, deps } = growthContext(s);
  const add = async (path: string, content: string) =>
    asOwner((tx) =>
      deps.memory.writeFile(
        tx,
        { kind: "user", userId: s.anaId },
        { op: "create", scopeId: s.ids.anaScope, path, content },
      ),
    );
  await add("MEMORY.md", "- Currently available");
  await add("weekly-log.md", "- Not an observation");
  const imported = await asOwner((tx) =>
    deps.memory.writeFile(
      tx,
      { kind: "user", userId: s.anaId },
      {
        op: "create",
        scopeId: s.ids.anaScope,
        path: "topics/import.md",
        content: "- Reviewed",
        outsideContent: true,
      },
    ),
  );
  await asOwner((tx) =>
    deps.memory.writeFile(tx, { kind: "user", userId: s.anaId }, { op: "review", fileId: imported!.id }),
  );
  await asOwner((tx) =>
    deps.memory.writeFile(
      tx,
      { kind: "agent", agentId: s.nova, onBehalfOfUserId: s.anaId },
      { op: "create", scopeId: s.ids.anaScope, path: "topics/bot.md", content: "- Bot content" },
    ),
  );
  const run = await night();
  const pack = await asOwner((tx) => loadGrowthEvidence(tx, deps, run, "private"));
  expect(pack?.targets.flatMap((t) => t.entries.map((e) => e.text))).toEqual(["Currently available"]);
  expect(JSON.stringify(pack)).not.toMatch(/Not an observation|Reviewed|Bot content/u);
});
