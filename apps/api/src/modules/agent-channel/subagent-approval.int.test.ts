import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { useHelperApproval } from "../../testing-helper-approval";
import { helperRecords } from "../../testing-helper-delivery";

const run = useHelperApproval();

it("uses one trusted helper identity in the parent card and Approvals, and refuses unsupported durations", () =>
  run(async ({ s, core, ask, decide, parent, request }) => {
    const { p, launch } = await parent();
    const x = await launch("Release notes");
    const id = await ask(x);
    const row = await request(id);
    const detail = await ok(s.sam.request("GET", `/api/v1/approvals/${id}`));
    expect(detail.subagent).toEqual({ id: x.input.laneId, name: "Release notes" });
    expect(row).toMatchObject({
      requested_for_user_id: s.samId,
      requested_by_agent_id: s.scoutId,
      event_id: x.input.eventId,
    });
    const [card] = (
      await s.su.query(
        "select m.conversation_id,c.title from app.messages m join app.message_cards c on c.message_id=m.id where m.id=$1",
        [row.card_message_id],
      )
    ).rows;
    expect(card.conversation_id).toBe(s.samDm);
    expect(card.title).toContain("Release notes");
    expect((await s.eve.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);
    expect((await decide(id, "always")).status).not.toBe(200);
    expect((await p.rows())[0]).toMatchObject({ status: "approval", approval_id: id });
    expect((await x.turn()).done_at).toBeTruthy();
    expect((await decide(id, "once", "denied")).status).toBe(200);
    await core.jobs.drain("background.helper");
    expect((await p.rows())[0]).toMatchObject({ status: "unresolved", approval_id: null });
    expect(await helperRecords(p, x.input.laneId)).toHaveLength(1);
  }));
