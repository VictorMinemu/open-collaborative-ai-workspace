import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { OcwMcpCall, type OcwMcpName, type OcwMcpScope } from "../../packages/contracts/src/ocw-mcp";
import { canonicalJson } from "../../packages/contracts/src/tool-approvals";
import { WorkspaceMcpStatus } from "../../packages/contracts/src/work-session";
import { ADMIN, API_URL } from "../tests/env";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs, SAM, userIdOf } from "./actors";
import { addBot, waitBotReady } from "./automations";
import { continueArgs, taskCardRow } from "./bot-tasks";
import { freshTeamBot } from "./bot-tools";
import { cellToken } from "./cell-token";
import { ALEX, postAs } from "./chat";
import { FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { workspaceFrameCounts } from "./keys-workspace-events";
import { memoryScopes, putMemoryFile } from "./memory";
import { asSuperuser } from "./superuser";
import { type FakeDeviceHandle, startFakeDevice } from "./work-zone-device";
import { startSessionAs, waitIdle } from "./work-zone-owners";
import { createTeamProject, linkRepo } from "./work-zone-projects";

const operationLabels: Record<OcwMcpScope, string> = {
  "identity:read": "Identify the acting member",
  "search:read": "Search workspace content",
  "chat:read": "Read conversations",
  "chat:post": "Post messages",
  "agent:ask": "Ask an agent",
  "tasks:read": "Read tasks",
  "tasks:stop": "Stop a task",
  "memory:read": "Read memory",
  "memory:propose": "Propose memory changes",
  "files:read": "Read files",
  "connectors:connect": "Connect services",
  "connectors:manage": "Manage who uses them",
};
const path = (session: string) => `/api/v1/work-sessions/${session}`;
const sessionUrl = (id: string) => `${BASE_URL}/work-zone/${id}`;
const action = (name: OcwMcpName, params: Record<string, unknown> = {}) =>
  OcwMcpCall.parse({ name, arguments: params });
const command = (calls: OcwMcpCall[]) =>
  ["Check the local sample.", ...calls.map((c) => `workspace ${JSON.stringify(c)}`)].join("\n");
const submit = async (api: APIRequestContext, session: string, calls: OcwMcpCall[]) => {
  const res = await api.post(`${path(session)}/prompts`, {
    data: { operationId: randomUUID(), body: command(calls) },
  });
  expect(res.status()).toBe(200);
};
async function state(api: APIRequestContext, id: string) {
  const res = await api.get(path(id));
  if (!res.ok()) return "unreadable";
  return ((await res.json()) as { workspaceMcpStatus?: { status: string } }).workspaceMcpStatus?.status;
}
/** Independent control for the real source binding and the active operation.
 * Only booleans leave the test database. */
async function liveSource(session: string, channel: string, member: string) {
  const state = await asSuperuser<{ source: boolean; member: boolean; running: boolean }>(
    `select
      exists(select 1 from app.workspace_mcp_sources where work_session_id=$1 and source_kind='conversation' and source_id=$2) as source,
      exists(select 1 from app.workspace_mcp_audience where work_session_id=$1 and user_id=$3) as member,
      mcp_generation is not null as running
    from app.work_sessions where id=$1`,
    [session, channel, member],
  );
  return state.rows[0];
}
async function audits(session: string, person: string) {
  return (
    await asSuperuser<{ operation: string; status: string }>(
      `select metadata->>'operation' operation,metadata->>'status' status
  from app.audit_events where action='workspace_mcp.call' and resource_id=$1 and actor_id=$2 order by occurred_at`,
      [session, person],
    )
  ).rows;
}
async function channelWithMembers(admin: APIRequestContext, members: string[], project: string) {
  const id = await createChannel(admin, `sample-${project}-${randomUUID().slice(0, 6)}`, "private");
  for (const member of members) {
    const added = await admin.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: member } });
    expect(added.ok()).toBe(true);
  }
  return id;
}

/** Observe the app's real subscriptions. Retain flags and counters only, never
 * the connection protocols, response body, browser events or command payload. */
function watch(page: Page, session: string, markers: string[]) {
  const observer = workspaceFrameCounts(session, markers);
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws") return;
    socket.on("framereceived", ({ payload }) => observer.read(payload));
  });
  return observer.counts;
}
async function showLog(page: Page, which: string) {
  const card = page.getByTestId("tool-card").filter({ hasText: which }).last();
  const turn = page
    .locator("[data-turn]")
    .filter({ has: page.getByTestId("tool-card").filter({ hasText: which }) })
    .last();
  await expect(card).toBeAttached({ timeout: 20000 });
  if (!(await card.isVisible())) {
    const button = turn.getByTestId("turn-summary").first();
    if (await button.isVisible()) await button.click();
    for (const row of await turn.locator('[data-testid="tool-group"] > button').all()) {
      if ((await row.isVisible()) && (await row.getAttribute("aria-expanded")) === "false") await row.click();
    }
  }
  await expect(card).toBeVisible();
  return card;
}
async function view(
  browser: Browser,
  project: string,
  ctx: typeof SAM | typeof ADMIN,
  session: string,
  markers: string[],
) {
  const client = await openAs(browser, ctx, project);
  const seen = watch(client.page, session, markers);
  await client.page.goto(sessionUrl(session));
  await expect(client.page.getByTestId("session-view")).toBeVisible({ timeout: 30000 });
  await expect.poll(() => seen.subscriptions).toBeGreaterThan(0);
  return { ...client, seen };
}
async function begin(admin: APIRequestContext, device: FakeDeviceHandle, title: string) {
  const id = await startSessionAs(admin, device.projectId, { visibility: { kind: "project" }, title });
  await waitIdle(admin, id);
  return id;
}
async function startDemoTask(cell: FakeCellPlugin, sam: APIRequestContext, channel: string, agentId: string) {
  const initial = await postAs(sam, channel, "@Porter prepare the local sample.", {
    mentions: [{ kind: "agent", id: agentId }],
  });
  let taskId = "";
  await cell.waitUntil(() => {
    const start = cell.taskRequests.find((r) => r.tool === "ocw_task_start");
    if (start?.body?.ok === true && typeof start.body.taskId === "string") taskId = start.body.taskId;
    return !!taskId && cell.taskRequests.some((r) => r.tool === "ocw_task_continue" && r.status === 200);
  }, 30000);
  return { taskId, root: initial.id };
}
async function storedNote(admin: APIRequestContext, project: string) {
  const scope = (await memoryScopes(admin)).find((s) => s.kind === "org");
  if (!scope) throw Error("No shared memory");
  const file = `brief-${project}.md`;
  const text = `First draft ${randomUUID()}`;
  await putMemoryFile(admin, scope.id, file, text);
  const read = async () => {
    const res = await admin.get(`/api/v1/memory/scopes/${scope.id}/file?path=${file}`);
    expect(res.status()).toBe(200);
    return (await res.json()) as { id: string; version: number; content: string };
  };
  const note = await read();
  const ref = { root: "memory", fileId: note.id };
  const version = createHash("sha256")
    .update(canonicalJson([ref, String(note.version)]))
    .digest("hex");
  return { read, hidden: text, ref, version, noteId: note.id, scopeId: scope.id, revision: note.version };
}
type Note = Awaited<ReturnType<typeof storedNote>>;

async function reviewNote(
  admin: APIRequestContext,
  sam: APIRequestContext,
  device: FakeDeviceHandle,
  page: Page,
  samId: string,
  n: Note,
) {
  const session = await begin(admin, device, "Sample note");
  const added = "Reviewed for the local rehearsal.";
  const { noteId, scopeId, revision } = n;
  await submit(sam, session, [
    action("memory", {
      op: "propose",
      change: "append",
      noteId,
      scopeId,
      revision,
      requestId: randomUUID(),
      body: added,
    }),
  ]);
  await expect
    .poll(async () => await audits(session, samId), { timeout: 45000 })
    .toEqual([{ operation: "memory", status: "ok" }]);
  await waitIdle(admin, session);
  const saved = (
    await asSuperuser<{ id: string }>(
      `select r.id from app.memory_proposals p join app.approval_requests r on r.resource_id=p.id
 where p.file_id=$1 and r.requested_for_user_id=$2 and r.status='pending'`,
      [noteId, samId],
    )
  ).rows;
  expect(saved.length).toBe(1);
  expect((await n.read()).version).toBe(revision);
  await page.goto(`${BASE_URL}/memory/proposals/${saved[0]?.id}`);
  await expect(page.getByTestId("memory-diff")).toContainText(added);
  await page.getByTestId("proposal-approve").click();
  await page.getByTestId("proposal-confirm").getByTestId("proposal-confirm-submit").click();
  await expect.poll(async () => (await n.read()).version).toBe(revision + 1);
  // The memory owner appends a full line, including its final newline.
  // Compare the entire result as a boolean so private text cannot be printed.
  expect((await n.read()).content === `${n.hidden}\n${added}\n`).toBe(true);
}

export async function exerciseWorkspaceTools(browser: Browser, project: string) {
  if (process.env.OCW_KEYS_PRIVATE !== "1") throw Error("Dedicated fixture required");
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const alexId = await ensureMember(admin, ALEX, "developer");
  const sam = await apiAs(SAM),
    alex = await apiAs(ALEX);
  const ownerId = await userIdOf(admin);
  const run = randomUUID().slice(0, 7);
  const root = mkdtempSync(join(tmpdir(), "ocw-workspace-fixture-"));
  const barrier = join(root, "continue");
  const release = () => {
    if (!existsSync(barrier)) writeFileSync(barrier, "", { flag: "wx", mode: 0o600 });
  };
  const views: { close(): Promise<void> }[] = [];
  const devices: FakeDeviceHandle[] = [];
  const held = new Set<string>();
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoReply: true,
    autoDone: true,
    autoAck: true,
    holdAgents: held,
    toolCallsFor: (m) =>
      m.message.text.includes("prepare the local sample")
        ? [
            { tool: "ocw_task_start", args: { goal: "Prepare the sample" } },
            { tool: "ocw_task_continue", args: continueArgs(1, { of: 2, afterSeconds: 600 }) },
          ]
        : [],
  });
  try {
    const control = await openAs(browser, ADMIN, project);
    views.push(control.context);
    const panel = control.page;
    await panel.goto(`${BASE_URL}/settings/mcp-servers`);
    const off = panel.getByRole("region", { name: "External access to Tandem" });
    await expect(off).toContainText("Your operator must configure an authorization server");
    await expect(off.getByRole("button")).toHaveCount(0);
    await evidencePair(off, "external-off", project);
    expect((await admin.get("/.well-known/oauth-protected-resource/api/v1/ocw-mcp")).status()).toBe(404);
    expect((await sam.post("/api/v1/ocw-mcp", { data: {} })).status()).toBe(404);
    const previous = await startFakeDevice(admin, {
      name: `Previous ${run}`,
      projectName: `legacy-${run}`,
      host: "service",
      workspacePeer: "legacy",
    });
    devices.push(previous);
    const old = await startSessionAs(admin, previous.projectId, { title: "Earlier device" });
    await waitIdle(admin, old);
    expect(await state(admin, old)).toBe("unsupported");
    await submit(admin, old, [action("whoami")]);
    await expect
      .poll(
        async () => {
          const row = await asSuperuser(
            "select 1 from app.work_prompts where work_session_id=$1 and completed_at is not null",
            [old],
          );
          return row.rowCount;
        },
        { timeout: 30000 },
      )
      .toBe(1);
    expect(await audits(old, ownerId)).toEqual([]);
    await previous.stop();
    devices.pop();

    const device = await startFakeDevice(admin, {
      name: `Workspace ${run}`,
      projectName: `sample-${run}`,
      host: "service",
      env: { OCW_RUNTIME_FAKE_HOLD_FILE: barrier },
    });
    devices.push(device);
    const team = await createTeamProject(admin, {
      name: `Planning ${run}`,
      members: [{ userId: samId }, { userId: alexId }],
    });
    await linkRepo(admin, team.unitId, device.projectId);
    const channel = await channelWithMembers(admin, [samId, alexId], project);
    const hidden = await channelWithMembers(admin, [], project);
    const canary = `Local agenda ${randomUUID()}`;
    await postAs(admin, channel, canary);
    const note = await storedNote(admin, project);
    await cell.start();
    const bot = await freshTeamBot(admin, "Porter");
    await waitBotReady(admin, bot);
    await addBot(admin, channel, bot);
    const task = await startDemoTask(cell, sam, channel, bot);
    await panel.goto(`${BASE_URL}/chat/${channel}?thread=${task.root}`);
    await expect(taskCardRow(panel, task.taskId)).toBeVisible();
    held.add(bot);
    const id = await begin(admin, device, "Shared agenda");
    const scope = { conversationId: channel };
    const post = `Meeting room ${run} is available.`;
    const question = `Can you check room ${run}?`;
    const calls = [
      action("whoami"),
      action("post", { ...scope, clientMessageId: randomUUID(), body: post }),
      action("ask_agent", { ...scope, clientMessageId: randomUUID(), agentId: bot, question }),
      action("tasks", { op: "inspect", taskId: task.taskId }),
      action("search", { query: "agenda", kind: "message", limit: 5 }),
      action("read", scope),
      action("memory", { op: "read", scopeId: note.scopeId, noteId: note.noteId, revision: note.revision }),
      action("files", { op: "read", ref: note.ref, version: note.version }),
      action("read", { conversationId: hidden }),
    ];
    await submit(sam, id, calls);
    await expect.poll(() => state(sam, id), { timeout: 30000 }).toBe("available");
    expect(await state(admin, id)).toBe("unavailable");
    const markers = [note.hidden, canary, root, device.ocwHome, "workspace.mcp.result", "workspaceMcpStatus"];
    const member = await view(browser, project, SAM, id, markers);
    views.push(member.context);
    const creator = await view(browser, project, ADMIN, id, markers);
    views.push(creator.context);
    const chip = member.page.getByTestId("workspace-tools").filter({ visible: true });
    await expect(chip).toHaveAttribute("data-state", "available");
    await expect(creator.page.getByTestId("workspace-tools").filter({ visible: true })).toHaveAttribute(
      "data-state",
      "unavailable",
    );
    if (project === "mobile") await chip.tap();
    else await chip.press("Enter");
    const details = member.page.getByTestId("workspace-tools-details").filter({ visible: true });
    await expect(details).toContainText("Available for your current prompt");
    const summary = details.getByRole("region", { name: "Tool availability" });
    await expect(summary).toBeFocused();
    const projected = WorkspaceMcpStatus.parse((await (await sam.get(path(id))).json()).workspaceMcpStatus);
    if (projected.status !== "available") throw Error("Missing live grant");
    await expect(details.getByRole("listitem")).toHaveText(
      projected.operations.map((op) => operationLabels[op]),
    );
    await expect(summary).toContainText(`${projected.operations.length} operation`);
    // Only the focused status fits above the composer on both viewports.
    await evidencePair(summary, "workspace-tools", project);
    await member.page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(chip).toBeFocused();
    release();
    await expect.poll(async () => (await audits(id, samId)).length, { timeout: 60000 }).toBe(calls.length);
    const performed = await audits(id, samId);
    for (const [i, call] of calls.entries()) {
      expect(
        performed[i]?.operation === call.name &&
          performed[i]?.status === (i === calls.length - 1 ? "denied" : "ok"),
      ).toBe(true);
    }
    expect(await audits(id, ownerId)).toHaveLength(0);
    await waitIdle(admin, id);
    await expect.poll(() => state(sam, id)).toBe("unavailable");
    const refusal = await showLog(member.page, "Not allowed");
    await evidencePair(refusal, "workspace-refused", project);
    await expect(member.page.getByTestId("tool-card").filter({ hasText: "Read files" }).last()).toContainText(
      "Completed",
    );
    await expect(
      member.page.getByTestId("tool-card").filter({ hasText: "Asked an agent" }).last(),
    ).toContainText("Waiting for a reply");
    await panel.goto(`${BASE_URL}/chat/${channel}`);
    await expect(panel.getByText(post, { exact: true }).first()).toBeVisible();
    await expect(panel.getByText(question, { exact: true }).first()).toBeVisible();
    const pending = await cell.waitFor(
      (e) =>
        e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.text === question,
      30000,
    );
    const turn = pending.data as unknown as MentionPayload;
    const posted = await asSuperuser(
      "select 1 from app.messages where conversation_id=$1 and author_id=$2 and body=$3",
      [channel, samId, post],
    );
    checkedControl("permitted", posted.rowCount === 1);
    await cell.reply(turn, "The room is available.");
    await cell.turnDone(turn, "replied");
    // Review a different revision so the note update cannot itself revoke
    // the controller test's retained file before the explicit ACL change.
    await reviewNote(admin, sam, device, panel, samId, await storedNote(admin, `${project}-review`));

    // Two connected viewers. One loses project membership, then the active
    // prompter loses the source while a call is held before its first effect.
    const drop = await admin.delete(`/api/v1/units/${team.unitId}/members/${alexId}`);
    expect(drop.ok()).toBe(true);
    await expect.poll(() => state(alex, id)).toBe("unreadable");
    expect(
      (
        await alex.post(`${path(id)}/prompts`, {
          data: { operationId: randomUUID(), body: command([action("read", scope)]) },
        })
      ).ok(),
    ).toBe(false);
    // Both subscribers need to have observed this prompt before source removal.
    const heldForMember = member.seen.events;
    const heldForCreator = creator.seen.events;
    unlinkSync(barrier);
    await submit(sam, id, [action("read", scope)]);
    await expect.poll(() => state(sam, id), { timeout: 30000 }).toBe("available");
    expect(await liveSource(id, channel, samId)).toEqual({ source: true, member: true, running: true });
    await expect.poll(() => member.seen.events).toBeGreaterThan(heldForMember);
    await expect.poll(() => creator.seen.events).toBeGreaterThan(heldForCreator);
    await expect(member.page.getByTestId("session-view")).toBeVisible();
    await expect(creator.page.getByTestId("session-view")).toBeVisible();
    await expect(chip).toHaveAttribute("data-state", "available");
    const before = member.seen.events;
    expect((await admin.delete(`/api/v1/channels/${channel}/members/user/${samId}`)).ok()).toBe(true);
    expect(await liveSource(id, channel, samId)).toEqual({ source: true, member: false, running: false });
    await expect.poll(() => state(sam, id)).toBe("unreadable");
    await expect(member.page.getByTestId("session-access-lost")).toBeVisible({ timeout: 20000 });
    expect(member.seen.revoked).toBe(1);
    const retained = creator.seen.events;
    release();
    await expect.poll(() => state(sam, id)).toBe("unreadable");
    await waitIdle(admin, id);
    await expect.poll(() => creator.seen.events).toBeGreaterThan(retained);
    expect(await state(admin, id)).not.toBe("unreadable");
    await expect(creator.page.getByTestId("session-view")).toBeVisible();
    await member.page.reload();
    checkedControl("refused", (await sam.get(path(id))).status() === 404);
    expect((await audits(id, samId)).length).toBe(calls.length);
    expect(member.seen.events).toBeGreaterThanOrEqual(before);
    expect(member.seen.afterLoss).toBe(0);
    expect(creator.seen.events).toBeGreaterThan(0);
    expect(creator.seen.revoked).toBe(0);
    expect(creator.seen.leaked || member.seen.leaked).toBe(false);
    await device.shutdown();
    await device.restart();
    const next = await begin(admin, device, "After reconnect");
    await submit(admin, next, [action("whoami")]);
    await expect
      .poll(async () => await audits(next, ownerId), { timeout: 30000 })
      .toEqual([{ operation: "whoami", status: "ok" }]);
    await waitIdle(admin, next);
    expect(await state(sam, id)).toBe("unreadable");
  } finally {
    release();
    await cell.stop();
    for (const room of views.reverse()) await room.close();
    for (const d of devices.reverse()) await d.stop();
    await Promise.all([sam.dispose(), alex.dispose(), admin.dispose()]);
    rmSync(root, { recursive: true, force: true });
  }
}
