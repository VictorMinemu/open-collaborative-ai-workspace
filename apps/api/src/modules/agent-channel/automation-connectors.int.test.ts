import { expect, it } from "vitest";
import { startConnectFixture } from "../../testing-connect";
import { fails, type Json, ok } from "../../testing-connectors";
import { tickOnce } from "../automation/runner";
import { createPermissionService } from "../organization";
import { deliverAutomationRun } from "./automation-runs";

/** A schedule its owner wrote reads the services they connected by talking to that same personal agent (ADR-0137). */
it("a personal agent's schedule can use the owner's connected services, and writes still ask", async () => {
  const f = await startConnectFixture();
  try {
    const { s, ana, novaId: agentId } = f;
    const { core } = s.stack.built;
    const bind = (ev: Json) => ({ agentId, eventId: ev.eventId });
    const call = (ev: Json, connector: string, tool: string) =>
      f.cell("/connectors/call", { ...bind(ev), connector, tool, arguments: {} });
    const server = await f.registerService("Meeting Notes", { personalAllowed: true });
    const notes = server.safeName as string;
    const asked = await f.turnOf(ana, f.novaDm, agentId);
    expect((await ok(f.connect(asked, { service: "Meeting Notes" }))).card).toBe("sign_in");
    const request = (await f.requests()).find((r) => r.turn_event_id === asked.eventId);
    const url = await f.signInViaCard(ana, request?.card_message_id);
    expect((await f.finishSignIn(ana, url)).status).toBe(302);

    const { automation } = await ok(
      ana.request("POST", "/api/v1/automations", {
        name: "Daily review",
        agentId,
        instructions: "Compare yesterday's meetings with the open work.",
        trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "UTC" } },
        target: { kind: "dm" },
      }),
      201,
    );
    async function turnEvent(eventId: string) {
      const { rows } = await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and payload->>'eventId'=$2",
        [`cell:${s.orgA}`, eventId],
      );
      return rows[0].payload as Json;
    }
    async function fire(trigger: "schedule" | "manual") {
      if (trigger === "manual")
        await ok(ana.request("POST", `/api/v1/automations/${automation.id}/run`), 202);
      else {
        await s.su.query("update app.automations set next_run_at=now()-interval '30 seconds' where id=$1", [
          automation.id,
        ]);
        await tickOnce(core);
      }
      await core.jobs.drain("automation.fire");
      const [run] = (
        await s.su.query(
          "select * from app.automation_runs where automation_id=$1 order by created_at desc limit 1",
          [automation.id],
        )
      ).rows as Json[];
      expect(run).toMatchObject({ trigger, status: "delivered" });
      return turnEvent(run?.agent_event_id);
    }

    for (const trigger of ["schedule", "manual"] as const) {
      const ev = await fire(trigger);
      expect(ev.turn.tools).toEqual(
        expect.arrayContaining(["ocw_connector_list", "ocw_connector_call", `${notes}__whoami`]),
      );
      expect(ev.turn.tools.some((t: string) => t.startsWith("ocw_browser_"))).toBe(false);
      // Nobody is watching: every change waits for the owner, even before outside content.
      expect(ev.turn.toolFlags[`${notes}__create_record`]).toMatchObject({
        approval: "always",
        sideEffecting: true,
      });
      const list = await ok(f.cell("/connectors/list", bind(ev)));
      expect(list.connectors.map((c: Json) => c.connector)).toContain(notes);
      expect((await ok(call(ev, notes, "whoami"))).isError).toBe(false);
      await fails(call(ev, notes, "create_record"), 409, "approval_required");
      await ok(f.cell(`/turns/${ev.eventId}/done`, { agentId, outcome: "replied" }));
    }

    // A run that a webhook or a mail starts keeps only the tools the owner granted by hand.
    const { rows } = await s.su.query(
      `insert into app.automation_runs (organization_id, automation_id, trigger, status)
        values ($1, $2, 'webhook', 'queued') returning id`,
      [s.orgA, automation.id],
    );
    const last = (
      await s.su.query(
        `select r.anchor_message_id, m.conversation_id from app.automation_runs r
          join app.messages m on m.id = r.anchor_message_id where r.automation_id = $1 limit 1`,
        [automation.id],
      )
    ).rows[0] as Json;
    const hooked = await core.db.withTenant({ organizationId: s.orgA, userId: f.anaId }, (tx) =>
      deliverAutomationRun(
        tx,
        { core, perms: createPermissionService(core) },
        {
          runId: rows[0].id,
          agentId,
          runAsUserId: f.anaId,
          anchorMessageId: last.anchor_message_id,
          conversationId: last.conversation_id,
          threadRootId: last.anchor_message_id,
          delivery: "dm",
          automation: { id: automation.id, name: "Daily review", instructions: "Look at the item." },
          trigger: "webhook",
          inbound: null,
          taintedAtStart: true,
          timeZone: "UTC",
        },
      ),
    );
    if (!hooked.delivered) throw new Error(hooked.reason);
    expect((await turnEvent(hooked.eventId)).turn.tools).not.toContain(`${notes}__whoami`);

    // Turning the tools off in the editor reaches the next run.
    await ok(ana.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, { tools: [] }));
    expect((await fire("schedule")).turn.tools).not.toContain(`${notes}__whoami`);
  } finally {
    await f.stop();
  }
}, 120000);
