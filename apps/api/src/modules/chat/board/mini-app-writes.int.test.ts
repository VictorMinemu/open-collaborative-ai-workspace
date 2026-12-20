import { randomUUID } from "node:crypto";
import { type MiniAppChange, type MiniAppCollection, SessionList, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { boardContext, inspectionBoard } from "../../../testing-mini-app-boards";
import { ok, type SkillsStack, startSkillsStack } from "../../../testing-skills";
import { projectMiniAppBoard } from "./mini-app-projection";
import { writeMiniAppBoard } from "./mini-app-writes";

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
});
afterAll(async () => s?.stop());

it("uses the owner edit and history path and masks the entire stale card", async () => {
  const board = await inspectionBoard(s),
    ctx = boardContext(s);
  const { collection, cardId: id, version } = board,
    alias = collection.alias;
  const session = SessionList.parse(await ok(s.ana.request("GET", "/api/v1/me/sessions"))).sessions.find(
    (v) => v.current,
  )!;
  const member = {
    organizationId: s.orgA,
    userId: s.anaId,
    sessionId: session.id,
    clientKind: session.clientKind,
  };
  const { fingerprint } = await ctx.core.db.withTenant(member, (tx) =>
    projectMiniAppBoard(tx, ctx, member, collection),
  );
  const call: MiniAppChange = {
    op: "ocw.db.update",
    alias,
    id,
    version,
    values: { report: "Ready" },
    unset: [],
  };
  const update = (actor: { userId: string; agentId?: string; turnBoardId?: string }, change: MiniAppChange) =>
    ctx.core.db.withTenant({ ...member, userId: actor.userId }, (tx) =>
      writeMiniAppBoard(tx, ctx, actor, collection, fingerprint, change, randomUUID()),
    );
  await expect(update({ userId: s.miaId }, call)).rejects.toMatchObject({ code: "mini_app_unavailable" });
  await expect(update({ ...member, agentId: randomUUID(), turnBoardId: board.id }, call)).rejects.toThrow();
  await expect(update(member, { ...call, values: { private_note: "Hidden" } })).rejects.toThrow();
  await expect(update(member, { ...call, values: { report: "@channel" } })).rejects.toThrow();
  const saved = await update(member, call);
  expect(saved).toEqual({ kind: "saved", id, version: version + 1 });
  const updated = await ok(s.ana.request("GET", board.path + "/" + id));
  expect(updated.fields).toMatchObject({ report: "Ready", private_note: "CANARY-ONLY-IN-CHAT" });
  expect(
    (await s.su.query("select edited_at from app.messages where id=$1", [id])).rows[0]?.edited_at,
  ).toBeTruthy();
  const conflict = await update(member, call).catch((e: unknown) => e);
  expect(conflict).toMatchObject({ code: "mini_app_conflict", statusCode: 409 });
  expect(JSON.stringify(conflict)).not.toMatch(/CANARY|Ready|private_note|card_version|messageId/);
  await ok(s.sam.request("POST", "/api/v1/channels/" + board.id + "/archive", {}));
  await expect(update(member, { ...call, version: version + 1 })).rejects.toThrow();
});

it("creates through Chat with an authenticated author and a pinned destination, never an invented private field", async () => {
  const board = await inspectionBoard(s),
    ctx = boardContext(s);
  const c: MiniAppCollection = { ...board.collection, operations: ["get", "query", "create"] };
  const session = SessionList.parse(await ok(s.ana.request("GET", "/api/v1/me/sessions"))).sessions.find(
    (v) => v.current,
  )!;
  const member = {
    organizationId: s.orgA,
    userId: s.anaId,
    sessionId: session.id,
    clientKind: session.clientKind,
  };
  const { fingerprint } = await ctx.core.db.withTenant(member, (tx) =>
    projectMiniAppBoard(tx, ctx, member, c),
  );
  const create = (values: typeof sampleVisit) =>
    ctx.core.db.withTenant(member, (tx) =>
      writeMiniAppBoard(
        tx,
        ctx,
        member,
        c,
        fingerprint,
        { op: "ocw.db.create", alias: c.alias, values },
        randomUUID(),
      ),
    );
  await expect(create({ site: "Required date absent" })).rejects.toThrow();
  const result = await create(sampleVisit);
  const posted = await ok(s.ana.request("GET", board.path + "/" + result.id));
  expect(posted.authorId).toBe(s.anaId);
  expect(posted.fields).toMatchObject(sampleVisit);
  expect(posted.fields.private_note ?? null).toBeNull();
});
