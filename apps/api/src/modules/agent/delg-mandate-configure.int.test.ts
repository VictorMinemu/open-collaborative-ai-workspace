import { randomUUID } from "node:crypto";
import { DelegationReview } from "@ocw/contracts";
import { withSavepoint } from "@ocw/db";
import { beforeAll, expect, it } from "vitest";
import { ownDelegationBot } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { applyReviewedConfiguration, delegatedConfiguration } from "./configure";

const setup = keysFixture();
let actor: string;
beforeAll(async () => {
  const f = setup();
  actor = (await ownDelegationBot(f, f.victor)).agentId;
  await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
});

it("uses the normal patch and provisioning path for exactly two allowed fields, once against a locked revision", async () => {
  const f = setup(),
    core = f.stack.built.core;
  const proposal = {
    operation: "configure",
    targetId: f.keeperId,
    changes: { name: "Stream", description: "A local helper" },
  };
  await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
    await withSavepoint(
      tx,
      async (sp) => {
        const before = await delegatedConfiguration(sp, actor, f.victorId, proposal);
        expect(before.change).toMatchObject({ username: "keeper", unitName: null, ownerAssignment: "none" });
        const review = DelegationReview.parse({
          requester: { id: f.victorId, name: "Manager" },
          actor: { id: actor, name: "One" },
          targetId: f.keeperId,
          unitId: null,
          scopeName: "Keeper",
          change: before.change,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
        const approved = { review, revision: before.revision, approvalId: randomUUID(), sessionId: null };
        if (review.change.operation !== "configure") throw new Error("Expected an edit");
        for (const patch of [{ username: "another" }, { ownerAssignment: "requester" as const }]) {
          await expect(
            applyReviewedConfiguration(core, sp, {
              ...approved,
              review: { ...review, change: { ...review.change, ...patch } },
            }),
          ).rejects.toThrow();
        }
        const dto = await applyReviewedConfiguration(core, sp, approved);
        expect(dto).toMatchObject({
          name: "Stream",
          description: "A local helper",
          status: "provisioning",
          username: "keeper",
          unitId: null,
          ownerUserId: null,
          modelProvider: "mock",
          modelId: "mock-1",
        });
        await expect(applyReviewedConfiguration(core, sp, approved)).rejects.toThrow();
      },
      () => false,
    );
  });
  expect((await f.su.query("select name from app.agents where id=$1", [f.keeperId])).rows[0].name).toBe(
    "Keeper",
  );
});

it("describes the edited bot’s owner without exposing another member or transferring ownership", async () => {
  const f = setup();
  const target = `/api/v1/agents/${f.keeperId}`;
  const assign = (ownerUserId: string | null) => ok(f.victor.request("PATCH", target, { ownerUserId }));
  const proposed = () =>
    f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, (tx) =>
      delegatedConfiguration(tx, actor, f.victorId, {
        operation: "configure",
        targetId: f.keeperId,
        changes: { name: "Heron" },
      }),
    );
  try {
    await assign(f.samId);
    const other = await proposed();
    expect(other.change.ownerAssignment).toBe("another_member");
    expect(JSON.stringify(other.change)).not.toContain(f.samId);
    expect(JSON.stringify(other.change)).not.toContain("Sam");
    await assign(f.victorId);
    const own = await proposed();
    expect(own.change.ownerAssignment).toBe("requester");
    expect(own.change.before).toEqual(other.change.before);
    expect(own.revision).not.toEqual(other.revision);
    expect(await ok(f.victor.request("GET", target))).toMatchObject({
      ownerUserId: f.victorId,
      name: "Keeper",
    });
  } finally {
    await assign(null);
  }
});

it("rejects a personal or acting bot, a foreign target and every unreviewed field", async () => {
  const f = setup(),
    core = f.stack.built.core;
  const second = await ownDelegationBot(f, f.sam);
  await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
    const attempt = (targetId: string, extra = {}) =>
      delegatedConfiguration(tx, actor, f.victorId, {
        operation: "configure",
        targetId,
        changes: { name: "New", ...extra },
      });
    for (const target of [actor, second.agentId, randomUUID()])
      await expect(attempt(target)).rejects.toThrow();
    for (const field of [
      "username",
      "avatarUrl",
      "modelProvider",
      "modelId",
      "unitId",
      "ownerUserId",
      "enabled",
      "instructions",
      "chatModels",
      "credentials",
      "tools",
      "capabilities",
      "policy",
    ])
      await expect(attempt(f.keeperId, { [field]: randomUUID() })).rejects.toThrow();
  });
});

it("rejects an ABA change after an ordinary edit and retains personal governance behavior", async () => {
  const f = setup(),
    core = f.stack.built.core;
  const ctx = { organizationId: f.orgA, userId: f.victorId };
  const proposal = { operation: "configure", targetId: f.keeperId, changes: { name: "Stream" } };
  const before = await core.db.withTenant(ctx, (tx) =>
    delegatedConfiguration(tx, actor, f.victorId, proposal),
  );
  for (const description of ["New description", null]) {
    await ok(f.victor.request("PATCH", `/api/v1/agents/${f.keeperId}`, { description }));
    await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
  }
  const after = await core.db.withTenant(ctx, (tx) =>
    delegatedConfiguration(tx, actor, f.victorId, proposal),
  );
  expect(after.change).toEqual(before.change);
  expect(after.revision).not.toBe(before.revision);
  expect((await f.sam.request("PATCH", `/api/v1/agents/${actor}`, { name: "No" })).status).toBe(404);
  expect((await f.eve.request("PATCH", `/api/v1/agents/${f.keeperId}`, { name: "No" })).status).toBe(404);
});
