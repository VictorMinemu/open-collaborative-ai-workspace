import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, Id, WorkPrompt, WorkSessionDetail } from "@ocw/contracts";
import { expect } from "@playwright/test";
import { installedPath } from "./support/workspace-application";
import type { CoordinationFixture } from "./work-zone-alerts";

const timeout = 15_000;

// Keep the three real secondary windows open while the primary changes the queue.
// Only synthetic test actors and the signed peer from the alerts fixture participate.
export async function checkWorkZoneCoordination({
  main,
  children,
  owner,
  userId,
  unit,
  id,
  device,
  barrier,
}: CoordinationFixture) {
  const path = `/api/v1/work-sessions/${id}`;
  const rules = "/api/v1/permission-rules";
  const request = async (method: string, endpoint: string, data?: unknown) => {
    const response = await owner.request(method, endpoint, data);
    expect(response.status).toBe(200);
    return response.body;
  };
  const read = async () => WorkSessionDetail.parse(await request("GET", path));
  const queue = main.getByTestId("queue-panel");
  const panel = main.getByTestId("session-panel");
  const view = main.getByTestId("session-view");
  const row = (key: string) => queue.locator(`[data-prompt-id="${key}"]`);
  // Everything the header's one line leaves out is behind ⋯.
  const details = main.getByTestId("session-details");
  const inDetails = async (look: () => Promise<unknown>) => {
    await main
      .getByTestId("session-header")
      .getByRole("button", { name: "Session actions", exact: true })
      .press("Enter");
    await expect(details).toBeVisible({ timeout });
    await look();
    await main.keyboard.press("Escape");
    await expect(details).toHaveCount(0, { timeout });
  };
  const radio = (name: string) => main.getByRole("radio", { name, exact: true });
  const secondary = async () => {
    expect(children).toHaveLength(3);
    for (const page of children) {
      expect(page.isClosed()).toBe(false);
      await expect(page.getByTestId("installed-session")).toBeVisible();
      expect(await page.evaluate(() => !("ocwDesktop" in window))).toBe(true);
    }
  };
  const send = async (body: string) => {
    const input = main.getByTestId("composer");
    await expect(input).toBeEditable({ timeout });
    await input.fill(body);
    const button = main.getByTestId("send-prompt");
    await expect(button).toBeEnabled({ timeout });
    await button.press("Enter");
    await expect(input).toHaveValue("", { timeout });
    await expect
      .poll(async () => (await read()).prompts.filter((p) => p.body === body).length, { timeout })
      .toBe(1);
    const prompt = WorkPrompt.parse((await read()).prompts.find((p) => p.body === body));
    expect(prompt.authorUserId === userId).toBe(true);
    return prompt.id;
  };
  const delivered = new Set<string>();
  const commands = new Set<string>();
  const start = async (key: string) => {
    const command = await device.command("prompt", id);
    expect(commands.has(command.id)).toBe(false);
    expect(typeof command.payload.promptId === "string").toBe(true);
    expect(delivered.has(command.payload.promptId as string)).toBe(false);
    expect(command.payload.promptId === key).toBe(true);
    commands.add(command.id);
    delivered.add(key);
    device.ack(command.id);
    device.event(id, { type: "prompt.started", promptId: key });
    await barrier(device);
  };
  const finish = async (key: string) => {
    device.event(id, { type: "prompt.completed", promptId: key, usage: { inputTokens: 1, outputTokens: 1 } });
    await barrier(device);
  };
  const grant = async (effect: "allow" | "deny") => {
    const { id: rule } = (await request("POST", rules, {
      subjectKind: "user",
      subjectId: userId,
      scopeUnitId: unit,
      permission: G.REORDER_QUEUE,
      effect,
    })) as { id: unknown };
    return Id.parse(rule);
  };
  const pending = (detail: WorkSessionDetail) => detail.prompts.filter((p) => p.status === "queued");
  const changes: string[] = [];
  let step = 1;
  try {
    await secondary();
    if (!(await read()).viewerCan?.includes(G.REORDER_QUEUE)) changes.push(await grant("allow"));
    expect((await read()).viewerCan?.includes(G.REORDER_QUEUE)).toBe(true);
    await main.bringToFront();
    await installedPath(main, `/work-zone/${id}`);
    await expect(view).toHaveAttribute("data-status", "idle", { timeout });
    const current = (await read()).session;
    expect(current.projectName === "Live project A" && current.teamProject?.id === unit).toBe(true);
    const link = main.getByTestId("session-project-link");
    await expect(link).toHaveText("Session alerts", { timeout });
    await expect(link).toHaveAttribute("href", `/work-zone/projects/${unit}`, { timeout });
    step = 2;
    await inDetails(async () => {
      for (const [current, next] of [
        ["Normal", "Verbose"],
        ["Verbose", "Summary"],
        ["Summary", "Normal"],
      ] as const) {
        await expect(radio(current)).toBeChecked({ timeout });
        await radio(current).press("ArrowRight");
        await expect(radio(next)).toBeChecked({ timeout });
      }
    });
    step = 3;
    const first = await send("Summarize the brief");
    await start(first);
    await expect(view).toHaveAttribute("data-status", "running", { timeout });
    const second = await send("Draft the notes");
    const third = await send("Check the title");
    await inDetails(() => expect(main.getByTestId("queue-count")).toHaveText("2", { timeout }));
    if (!(await queue.isVisible())) {
      await main
        .getByTestId("session-header")
        .getByRole("button", { name: "Session actions", exact: true })
        .press("Enter");
      await details.getByTestId("open-queue").press("Enter");
    }
    await expect(queue).toBeVisible({ timeout });
    await panel.getByRole("tab", { name: "Activity" }).press("Enter");
    await expect(main.getByTestId("activity-panel")).toBeVisible({ timeout });
    await panel.getByRole("tab", { name: "Queue" }).press("Enter");
    step = 4;
    const moveFirst = async (key: string) => {
      const move = row(key).getByRole("button", { name: /^Move up/ });
      await expect(move).toBeEnabled({ timeout });
      const before = (await read()).session.queueRevision;
      expect(typeof before).toBe("number");
      await move.press("Enter");
      await expect(queue.locator("[data-prompt-id]").first()).toHaveAttribute("data-prompt-id", key, {
        timeout,
      });
      await expect.poll(async () => (await read()).session.queueRevision, { timeout }).toBe(before! + 1);
      const changed = await read();
      expect(
        pending(changed)
          .map((p) => p.id)
          .join() === [key, second].join(),
      ).toBe(true);
      await expect(row(second).getByRole("button", { name: /^Move up/ })).toBeEnabled({ timeout });
      return changed;
    };
    // Exercise a successful move while the permission is still live.
    await moveFirst(third);
    await finish(first);
    await start(third);
    // Placement is rechecked at dispatch. An earlier move cannot survive its
    // controller losing reorder rights, even when the author may still write.
    const fourth = await send("Prepare the headings");
    const changed = await moveFirst(fourth);
    step = 5;
    changes.push(await grant("deny"));
    await expect
      .poll(async () => (await read()).viewerCan?.includes(G.REORDER_QUEUE), { timeout })
      .toBe(false);
    await expect(queue.getByTestId("queue-handle")).toHaveCount(0, { timeout });
    await expect(row(second).getByRole("button", { name: /^Edit prompt/ })).toBeEnabled({ timeout });
    const denied = await owner.request("PATCH", `${path}/prompts/${second}`, {
      index: 0,
      operationId: randomUUID(),
      expectedVersion: pending(changed)[1]!.version,
      expectedQueueRevision: changed.session.queueRevision,
    });
    expect(denied.status).toBe(403);
    expect((await read()).session.queueRevision).toBe(changed.session.queueRevision);
    await secondary();
    step = 6;
    const afterDenial = await read();
    expect(
      pending(afterDenial)
        .map((p) => p.id)
        .join() === [fourth, second].join(),
    ).toBe(true);
    await finish(third);
    await start(second);
    step = 7;
    const rejected = (await read()).prompts.find((p) => p.id === fourth);
    expect(rejected?.status).toBe("failed");
    expect(delivered.has(fourth)).toBe(false);
    await finish(second);
    await expect(view).toHaveAttribute("data-status", "idle", { timeout });
    await inDetails(() => expect(main.getByTestId("queue-count")).toHaveText("0", { timeout }));
    const done = await read();
    expect(delivered.size).toBe(3);
    expect(commands.size).toBe(3);
    expect(done.prompts).toHaveLength(4);
    expect(
      done.prompts.every((p) =>
        p.id === fourth ? p.status === "failed" : p.status === "completed" && delivered.has(p.id),
      ),
    ).toBe(true);
    // Alerts for the session in view are intentionally suppressed. Leave both
    // live sessions before the independent disconnect notification check.
    await installedPath(main, "/work-zone");
    await expect(view).toHaveCount(0, { timeout });
    await secondary();
    console.log(
      JSON.stringify({
        coordinated: delivered.size,
        modes: 3,
        reordered: 2,
        refusedBeforeDispatch: 1,
        refused: denied.status,
        secondaryWindows: children.length,
      }),
    );
  } catch (error) {
    const line =
      error instanceof Error ? /work-zone-coordination\.ts:(\d+):/.exec(error.stack ?? "")?.[1] : undefined;
    throw Error(`Desktop coordination check ${step} failed (${line ?? 0})`);
  } finally {
    for (const rule of changes.reverse()) await request("DELETE", `${rules}/${rule}`);
  }
}
