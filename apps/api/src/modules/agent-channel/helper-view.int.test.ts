import { BackgroundTaskView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok, type Res } from "../../testing-sandbox";

const fixture = useBackground();
it("projects helper facts for the original audience without another person's instructions, controls or hidden evidence", async () => {
  const { s, core, channelId } = fixture.get();
  await ok(
    s.victor.request("POST", `/api/v1/channels/${channelId}/members`, {
      kind: "user",
      id: s.alexId,
    }) as Promise<Res>,
  );
  await withPrivateCell(s, async () => {
    const p = await helperParent(s, channelId);
    const a = await p.launch("Date reader", {
      assignment: "Only show this instruction to Sam",
      references: [p.reference],
    });
    const b = await p.launch("Quantity");
    const x = await dispatchTestHelper(core, p, a.helperId);
    await x.accepted();
    await ok(answerHelper(x, p.reference, "Receipt dated Friday"));
    const path = `${p.url}/background`;
    const read = async (who = s.sam) =>
      BackgroundTaskView.parse(await ok(who.request("GET", path) as Promise<Res>));
    const owner = await read();
    expect(owner.helpers).toMatchObject([
      {
        status: "complete",
        name: "Date reader",
        assignment: "Only show this instruction to Sam",
        canStop: false,
      },
      { name: "Quantity", canStop: true },
    ]);
    expect(owner.helpers[0]?.claims[0]?.text).toBe("Receipt dated Friday");
    expect((await s.eve.request("GET", path)).status).toBe(404);
    for (const who of [s.victor, s.alex]) {
      const view = await read(who);
      expect(view.helpers).toMatchObject([
        { name: "Date reader", assignment: null, canStop: false, approvalId: null },
        { name: "Quantity", assignment: null, canStop: false },
      ]);
      expect(JSON.stringify(view)).not.toContain("Only show");
      expect((await p.stopAs(b.helperId, who)).status).toBe(404);
    }
    await s.su.query("update app.messages set deleted_at=now(),body='',mentions='[]' where id=$1", [
      p.reference.id,
    ]);
    for (const who of [s.victor, s.alex, s.sam]) {
      const view = await read(who);
      expect(view.helpers[0]).toMatchObject({ assignment: null, claims: [{ text: null, evidence: [] }] });
      expect(JSON.stringify(view)).not.toContain("Receipt dated Friday");
    }
    await ok(
      s.victor.request("DELETE", `/api/v1/channels/${channelId}/members/user/${s.alexId}`) as Promise<Res>,
    );
    expect((await s.alex.request("GET", path)).status).toBe(404);
    expect((await read()).helpers).toHaveLength(0);
  });
});
it("distinguishes a disconnected cell, insufficient remaining turns and a retained terminal slot", async () => {
  const { s } = fixture.get();
  const read = async (url: string) =>
    BackgroundTaskView.parse(await ok(s.sam.request("GET", `${url}/background`) as Promise<Res>));
  const path = await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("Reader");
    expect((await read(p.url)).unavailable).toBeNull();
    expect((await p.stopAs(a.helperId)).status).toBe(200);
    expect((await read(p.url)).helpers).toMatchObject([
      { name: "Reader", status: "stopped", canStop: false },
    ]);
    await s.su.query("update app.bot_tasks set turns_used=max_turns-1 where id=$1", [p.taskId]);
    expect((await read(p.url)).unavailable).toBe("limit");
    await s.su.query("update app.bot_tasks set turns_used=2 where id=$1", [p.taskId]);
    return p.url;
  });
  expect((await read(path)).unavailable).toBe("unsupported");
});
