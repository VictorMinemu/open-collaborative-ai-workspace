import { randomUUID } from "node:crypto";
import { BackgroundTaskView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok, type Res } from "../../testing-sandbox";
import { taskRow } from "../../testing-tasks";

const f = useBackground();
it("isolates two mailboxes and atomically closes only the requested slot despite a late send", async () => {
  const { s } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const alpha = (await p.launch("Alpha")).helperId,
      beta = (await p.launch("Beta")).helperId;
    const requestId = randomUUID();
    expect((await p.send(alpha, "Read one", { requestId })).ok).toBe(true);
    expect((await p.send(alpha, "Read one", { requestId })).ok).toBe(true);
    expect((await p.send(beta, "Read two")).ok).toBe(true);
    expect((await p.rows()).map((r) => r.mailbox)).toEqual([["Read one"], ["Read two"]]);
    expect((await p.stopAs(alpha, s.alex)).status).toBe(404);
    expect((await p.stopAs(alpha, s.eve)).status).toBe(404);
    await Promise.all([p.send(alpha, "Racing instruction"), ok(p.stopAs(alpha))]);
    expect((await p.send(alpha, "Too late")).code).toBe("stopped");
    expect((await p.list()).items).toMatchObject([
      { helperId: alpha, status: "stopped" },
      { helperId: beta, status: "queued" },
    ]);
    const detail = BackgroundTaskView.parse(
      await ok(s.sam.request("GET", `${p.url}/background`) as Promise<Res>),
    );
    expect(detail.helpers).toMatchObject([
      { name: "Alpha", canStop: false },
      { name: "Beta", canStop: true },
    ]);
    expect((await taskRow(s, p.taskId)).current_event_id).toBe(p.origin.eventId);
    expect((await p.rows()).map((r) => r.mailbox)).toEqual([[], ["Read two"]]);
    expect((await p.send(randomUUID(), "Elsewhere")).code).toBe("not_in_turn");
  });
});
