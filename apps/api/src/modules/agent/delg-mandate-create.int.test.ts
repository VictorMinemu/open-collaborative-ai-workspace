import { randomUUID } from "node:crypto";
import { DELEGATION_INSTRUCTIONS, DelegationReview } from "@ocw/contracts";
import { withSavepoint } from "@ocw/db";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { createTeamAgent } from "./create";
import { delegatedCreation, reviewedCreation } from "./delegation-template";

const setup = keysFixture();

it.each(["unit", "organization"])(
  "pins a %s bot's exact identity and safe defaults inside the ordinary creation service",
  async (scope) => {
    const f = setup();
    const core = f.stack.built.core;
    const unitId = scope === "unit" ? f.salesEast : null;
    const requester = { id: f.victorId, name: "Manager" };
    const proposal = {
      operation: "create" as const,
      unitId,
      name: "Orchard Team",
      description: "A local helper",
    };
    const targetId = randomUUID();
    // Exercise the domain write in a discarded savepoint. Only the registered approval kind can commit it.
    await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
      const change = await delegatedCreation(core, tx, requester, proposal);
      const review = DelegationReview.parse({
        requester,
        actor: { id: randomUUID(), name: "Helper" },
        targetId,
        unitId,
        scopeName: "Team",
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        change,
      });
      expect(change).toMatchObject({
        username: "orchard-team",
        after: { name: proposal.name, description: proposal.description },
        instructions: DELEGATION_INSTRUCTIONS,
        templateVersion: 1,
        capabilities: [],
        modelProvider: "mock",
        modelId: "mock-1",
      });
      await withSavepoint(
        tx,
        async (sp) => {
          const input = await reviewedCreation(core, sp, review);
          const { row } = await createTeamAgent(core, sp, input, {
            userId: requester.id,
            delegation: { targetId, approvalId: randomUUID() },
          });
          expect(row).toMatchObject({
            id: targetId,
            unitId,
            scope: "team",
            ownerUserId: unitId ? requester.id : null,
            status: "provisioning",
            username: change.username,
            instructions: DELEGATION_INSTRUCTIONS,
            modelProvider: change.modelProvider,
            modelId: change.modelId,
            capabilities: {
              internet: false,
              memory: false,
              dateTime: false,
              replyMode: "mentions",
              longTasks: false,
              browser: false,
              sandbox: false,
              dailyLimit: 100,
            },
          });
          expect(row.chatModels).toEqual([]);
          await expect(reviewedCreation(core, sp, review)).rejects.toMatchObject({ code: "username_taken" });
        },
        () => false,
      );
      await expect(
        reviewedCreation(core, tx, { ...review, change: { ...change, modelId: "unavailable" } }),
      ).rejects.toMatchObject({ code: "delegation_changed" });
      await expect(reviewedCreation(core, tx, { ...review, unitId: randomUUID() })).rejects.toMatchObject({
        code: "delegation_changed",
      });
      for (const extra of [
        { instructions: "More authority" },
        { capabilities: ["browser"] },
        { grant: true },
        { username: "another" },
        { owner: null, modelProvider: "openai-codex" },
      ]) {
        await expect(
          reviewedCreation(core, tx, { ...review, change: { ...change, ...extra } }),
        ).rejects.toThrow();
      }
    });
    expect((await f.su.query("select id from app.agents where id=$1", [targetId])).rowCount).toBe(0);
  },
);

it("does not choose a suffix or disclose personal agents and does not accept injected provisioning fields", async () => {
  const f = setup(),
    core = f.stack.built.core;
  const requester = { id: f.victorId, name: "Manager" };
  const request = { operation: "create" as const, unitId: null, name: "Keeper" };
  await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
    await expect(delegatedCreation(core, tx, requester, request)).rejects.toMatchObject({
      code: "username_taken",
    });
    const input = { ...request, name: "Second", prompt: "Injected" };
    await expect(delegatedCreation(core, tx, requester, input)).rejects.toThrow();
    await expect(delegatedCreation(core, tx, requester, { ...request, name: "everyone" })).rejects.toThrow();
  });
});
