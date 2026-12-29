import { randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { ServerFrame } from "../../packages/contracts/src/realtime";
import {
  CreatePromptRequest,
  CreateWorkSessionRequest,
  UpdatePromptRequest,
  WorkHistoryPage,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDraft,
  WorkSessionParticipant,
  WorkTranscriptPage,
} from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  openNewSession,
  pickAgentModel,
  pickFolder,
  pickMode,
  typeFirstPrompt,
} from "../support/new-session";
import {
  inDetails,
  onPhone,
  openPhonePanel,
  sessionActions,
  sessionHeader,
} from "../support/session-controls";
import { asSuperuser } from "../support/superuser";
import { releaseFixtureCheckout, startFakeDevice, startReplayDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject, shareDevice } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
const sessions = "/api/v1/work-sessions";
const origin = { origin: BASE_URL };
const prefix = "Café 🪷";
const answer = `${prefix} is ready.`;
const header = (page: Page, name: string) => sessionHeader(page).getByRole("button", { name, exact: true });
const status = (page: Page, value: string) =>
  expect(page.getByTestId("session-view")).toHaveAttribute("data-status", value, { timeout });
const composer = (page: Page) => page.getByTestId("composer");
const send = (page: Page) => page.getByTestId("send-prompt");
const queue = (page: Page) => page.getByTestId("queued-prompt");

type Scene = {
  admin: APIRequestContext;
  owner: string;
  member: string;
  host: Page;
  peer: Page;
  cleanup: Array<() => Promise<unknown>>;
};

async function together(browser: Browser, run: (scene: Scene) => Promise<void>) {
  test.setTimeout(210_000);
  const admin = await apiAs(ADMIN);
  const cleanup: Scene["cleanup"] = [() => admin.dispose()];
  try {
    const owner = await userIdOf(admin);
    const member = await ensureMember(admin, SAM, "developer");
    // Each project swaps which controller uses the phone. Both are web clients.
    const form = test.info().project.name;
    const a = await openAs(browser, ADMIN, form === "mobile" ? "desktop" : "mobile");
    cleanup.push(() => a.context.close());
    const b = await openAs(browser, SAM, form);
    cleanup.push(() => b.context.close());
    await run({ admin, owner, member, host: a.page, peer: b.page, cleanup });
  } finally {
    let failed = 0;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failed++;
      });
    expect.soft(failed, "release every scoped fixture").toBe(0);
  }
}

async function project(
  { admin, member, cleanup }: Scene,
  device: { deviceId: string; projectId: string; projectName: string },
  rules: [string, (typeof G)[keyof typeof G]][],
) {
  const team = await createTeamProject(admin, { name: device.projectName, members: [{ userId: member }] });
  cleanup.push(() => removeTeamProject(admin, team));
  await linkRepo(admin, team.unitId, device.projectId);
  await shareDevice(admin, device.deviceId, member);
  for (const [subjectId, permission] of rules) {
    const reply = await admin.post("/api/v1/permission-rules", {
      data: { effect: "allow", permission, subjectKind: "user", subjectId, scopeUnitId: team.unitId },
    });
    expect(reply.status(), "grant only in this project").toBe(200);
    const id = Id.parse((await reply.json()).id);
    cleanup.push(async () => expect((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true));
  }
}

async function detail(page: Page, id: string) {
  const res = await page.request.get(`${API_URL}${sessions}/${id}`, { headers: origin });
  expect(res.status(), "current viewer reads the session").toBe(200);
  const view = WorkSessionDetail.parse(await res.json());
  expect(view.session.id === id).toBe(true);
  return view;
}

async function submit(page: Page, id: string, body: string) {
  await composer(page).fill(body);
  await expect(send(page)).toBeEnabled({ timeout });
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url() === `${API_URL}${sessions}/${id}/prompts`,
      { timeout },
    ),
    send(page).press("Enter"),
  ]);
  expect(response.status()).toBe(200);
  const input = CreatePromptRequest.parse(response.request().postDataJSON());
  const saved = WorkPrompt.parse(await response.json());
  expect(!!input.operationId && saved.operationId === input.operationId && saved.body === body).toBe(true);
  await expect(composer(page)).toHaveValue("");
  return saved;
}

async function see(page: Page, actor: string, label: string) {
  const avatar = page.getByTestId("session-header").getByTestId("presence-avatar");
  await expect(avatar).toHaveCount(1, { timeout });
  expect((await avatar.getAttribute("data-user-id")) === actor).toBe(true);
  await expect(avatar.getByTestId("presence-dot")).toHaveAccessibleName(label, { timeout });
}

async function layout(page: Page) {
  const bar = page.getByTestId("session-header");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect
      .poll(() =>
        page.evaluate(() => [
          document.documentElement.classList.contains("dark"),
          matchMedia("(prefers-reduced-motion: reduce)").matches,
        ]),
      )
      .toEqual([colorScheme === "dark", true]);
    for (const percent of [100, 125]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}%`;
      }, percent);
      expect(
        await bar.evaluate((el) =>
          Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth),
        ),
      ).toBeLessThanOrEqual(1);
      const target = onPhone(page) ? sessionActions(page) : header(page, "Queue");
      await target.focus();
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
  });
}

async function requestHost({ host, peer }: Scene, device: Awaited<ReturnType<typeof startReplayDevice>>) {
  const dialog = await openNewSession(peer);
  await pickFolder(peer, device.projectName);
  await pickAgentModel(peer, "claude-code");
  await pickMode(peer, "Ask first");
  const body = "Outline the release.";
  await typeFirstPrompt(peer, body);
  const [response] = await Promise.all([
    peer.waitForResponse((r) => r.request().method() === "POST" && r.url() === `${API_URL}${sessions}`, {
      timeout,
    }),
    dialog.getByTestId("start-session").press("Enter"),
  ]);
  expect(response.status()).toBe(202);
  const { operationId } = CreateWorkSessionRequest.parse(response.request().postDataJSON());
  const draft = WorkSessionDraft.parse(await response.json());
  const id = draft.sessionId;
  expect(!!operationId && draft.state === "pending").toBe(true);
  await expect(dialog.getByTestId("launch-request")).toContainText("Waiting for the device owner", {
    timeout,
  });
  await expect(peer.getByTestId("session-view")).toHaveCount(0);
  await host.goto(`${BASE_URL}/settings/devices`);
  const review = host.getByTestId("host-request").filter({ hasText: device.projectName });
  await expect(review).toHaveCount(1, { timeout });
  await expect(review).toContainText(SAM.name);
  expect((await review.innerHTML()).includes(body)).toBe(false);
  expect((await peer.request.get(`${API_URL}${sessions}/${id}`, { headers: origin })).status()).toBe(404);
  const pending = await asSuperuser<{ empty: boolean }>(
    `select not exists(select from app.device_commands where work_session_id=$1)
       and not exists(select from app.work_prompts where work_session_id=$1)
       and not exists(select from app.ai_usage_records where work_session_id=$1) as empty`,
    [id],
  );
  expect(pending.rows[0]?.empty, "nothing ran before review").toBe(true);
  const [decision] = await Promise.all([
    host.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        r.url() === `${API_URL}/api/v1/work-admissions/${draft.requestId}/decision`,
      { timeout },
    ),
    review.getByRole("button", { name: "Approve once" }).press("Enter"),
  ]);
  expect(decision.status()).toBe(200);
  return { id, operationId, body };
}

// Count only this topic's subscription and closure. The frame and signed proofs never leave the fixture.
function observe(page: Page, id: string) {
  const counts = { joins: 0, closes: 0 };
  page.on("websocket", (socket) => {
    let joined = false;
    socket.on("framereceived", ({ payload }) => {
      if (joined || typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
      if (frame?.op === "subscribed" && frame.topic === `ws:${id}`) {
        joined = true;
        counts.joins++;
      }
    });
    socket.on("close", () => {
      if (joined) counts.closes++;
    });
  });
  return counts;
}

async function visibleAnswers(page: Page, texts: string[], seq: number) {
  await expect
    .poll(
      () =>
        page
          .getByTestId("assistant-message")
          .evaluateAll(
            (rows, expected) =>
              rows.length === expected.texts.length &&
              rows.every((row, i) => row.textContent?.trim() === expected.texts[i]) &&
              rows.at(-1)?.getAttribute("data-answer-seq") === String(expected.seq),
            { texts, seq },
          ),
      { timeout, message: "one answer per turn at the committed sequence" },
    )
    .toBe(true);
}

async function checkpoint(page: Page, id: string, prompt: string, text: string) {
  let seq = 0;
  await expect
    .poll(
      async () => {
        const view = await detail(page, id);
        const item = view.assistantPrefixes?.items[0];
        const running = view.prompts.find((p) => p.id === prompt && p.status === "running");
        if (!item || !running?.attemptId || view.assistantPrefixes?.items.length !== 1) return false;
        seq = item.lastSeq;
        return (
          item.attemptId === running.attemptId &&
          item.messageId === `${prompt}-replay` &&
          !item.interrupted &&
          item.text === text &&
          item.start === 0 &&
          item.end === Buffer.byteLength(text) &&
          item.highWater === item.end &&
          seq <= view.lastSeq
        );
      },
      { timeout, message: "recover the signed attempt at its UTF-8 boundary" },
    )
    .toBe(true);
  return seq;
}

async function editQueue(
  { host, peer }: Scene,
  id: string,
  second: WorkPrompt,
  third: WorkPrompt,
  edited: string,
) {
  const prompts = `${API_URL}${sessions}/${id}/prompts`;
  const rows = host.getByTestId("timeline-queued");
  await expect(rows).toHaveCount(2, { timeout });
  const edit = async (draft: string) => {
    await rows.filter({ hasText: second.body }).getByTestId("timeline-edit").press("Enter");
    const field = rows.getByRole("textbox", { name: "Edit prompt" });
    await expect(field).toBeFocused();
    await field.fill(draft);
  };
  const save = async () => {
    const [response] = await Promise.all([
      host.waitForResponse((r) => r.request().method() === "PATCH" && r.url() === `${prompts}/${second.id}`, {
        timeout,
      }),
      rows.getByRole("button", { name: "Save", exact: true }).press("Enter"),
    ]);
    return response;
  };
  // Save the version that was opened before a teammate moved the other prompt.
  await edit("Discard this stale edit.");
  if (onPhone(peer)) await openPhonePanel(peer, "queue");
  else await header(peer, "Queue").press("Enter");
  await expect(queue(peer)).toHaveCount(2, { timeout });
  await expect(queue(peer).first()).toContainText(second.body);
  await expect(queue(peer).first().getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  const [moved] = await Promise.all([
    peer.waitForResponse((r) => r.request().method() === "PATCH" && r.url() === `${prompts}/${third.id}`, {
      timeout,
    }),
    queue(peer).last().getByRole("button", { name: "Move up" }).press("Enter"),
  ]);
  expect(moved.status()).toBe(200);
  await expect(queue(peer).first()).toContainText(third.body, { timeout });
  await expect(rows.first()).toContainText(third.body, { timeout });
  const stale = await save();
  expect(stale.status()).toBe(409);
  expect((await stale.json()).error?.code === "queue_conflict").toBe(true);
  await expect(
    host.getByText("The queue changed. Refresh it before making another change.", { exact: true }),
  ).toBeVisible({ timeout });
  await expect(rows.last()).toContainText(second.body);
  await edit(edited);
  const updated = await save();
  expect(updated.status()).toBe(200);
  const mutation = (response: typeof updated) => UpdatePromptRequest.parse(response.request().postDataJSON());
  expect(mutation(updated).expectedQueueRevision! > mutation(stale).expectedQueueRevision!).toBe(true);
  await expect(queue(peer).last()).toContainText(edited, { timeout });

  // The current Queue renders these flags but has no controls to set them. Submit with the same
  // signed-in browser and check that a retry with the original versions changes the order only once.
  const mark = async (target: string, patch: { priority: "high" } | { runNext: true }) => {
    const before = await detail(peer, id);
    const item = before.prompts.find((p) => p.id === target)!;
    const data = UpdatePromptRequest.parse({
      operationId: randomUUID(),
      expectedVersion: item.version,
      expectedQueueRevision: before.session.queueRevision,
      ...patch,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await peer.request.patch(`${prompts}/${target}`, { headers: origin, data });
      expect(response.status()).toBe(200);
    }
    expect((await detail(peer, id)).session.queueRevision).toBe(before.session.queueRevision! + 1);
    return data.operationId!;
  };
  const priority = await mark(third.id, { priority: "high" });
  await expect(queue(peer).first()).toContainText("High priority", { timeout });
  const next = await mark(second.id, { runNext: true });
  await expect(queue(peer).first()).toContainText("Runs next", { timeout });
  await expect(queue(peer).first()).toContainText(edited);
  await expect(queue(peer).last()).toContainText("High priority");
  await expect(rows.first()).toContainText(edited, { timeout });
  await expect(rows.last()).toContainText(third.body);
  if (peer.viewportSize()!.width < 768) await peer.keyboard.press("Escape");
  else await header(peer, "Queue").press("Enter");
  await expect(peer.getByTestId("queue-panel")).toBeHidden();
  return [mutation(moved).operationId!, mutation(updated).operationId!, priority, next];
}

async function archiveAndRead(page: Page, id: string, previous: string, edited: string, second: WorkPrompt) {
  // Each login replays its own session and organization changes on reload.
  // Let those invalidations finish before making the explicit history request.
  let ready = false;
  page.on("websocket", (socket) => {
    let user = false;
    let org = false;
    socket.on("framereceived", ({ payload }) => {
      if (ready || typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
      if (frame?.op !== "subscribed") return;
      user ||= frame.topic.startsWith("user:");
      org ||= frame.topic.startsWith("org:");
      ready = user && org;
    });
  });
  await page.goto(`${BASE_URL}/work-zone`);
  await expect.poll(() => ready, { timeout }).toBe(true);
  const trigger = page.getByTestId("work-history-open");
  if (page.viewportSize()!.width < 768 && !(await trigger.isVisible()))
    await page.getByTestId("mobile-nav-trigger").click();
  await trigger.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("work-history-query");
  await expect(input).toBeFocused({ timeout });
  const search = async (q: string) => {
    await input.fill(q);
    const [result] = await Promise.all([
      page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === `${sessions}/history` && new URL(r.url()).searchParams.get("q") === q,
        { timeout },
      ),
      input.press("Enter"),
    ]);
    expect(result.status()).toBe(200);
    return WorkHistoryPage.parse(await result.json()).items;
  };
  expect((await search(previous)).length).toBe(0);
  await expect(page.getByTestId("work-history-empty")).toBeVisible();
  const hits = await search(edited);
  expect(hits.length === 1 && hits[0]?.sessionId === id).toBe(true);
  const hit = page.getByTestId("work-history-hit");
  await expect(hit).toHaveCount(1);
  await hit.focus();
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `${sessions}/${id}/transcript` &&
        new URL(r.url()).searchParams.get("before") === hits[0]!.cursor,
      { timeout },
    ),
    page.keyboard.press("Enter"),
  ]);
  expect(response.status()).toBe(200);
  const result = WorkTranscriptPage.parse(await response.json());
  const item = result.items.at(-1);
  expect(
    result.sessionId === id &&
      item?.kind === "prompt" &&
      item.seq === result.matchSeq &&
      item.id === second.id &&
      item.authorUserId === second.authorUserId &&
      item.body === edited,
  ).toBe(true);
  const match = page.getByTestId("work-history-match");
  await expect(match).toBeFocused({ timeout });
  await expect(match).toHaveAttribute("data-history-seq", String(result.matchSeq));
  await expect(match).toContainText(edited);
  await expect(page).toHaveURL(`${BASE_URL}/work-zone/${id}`);
  await status(page, "archived");
  return result.matchSeq;
}

// Match the browser intents, dispatch audit and settled attempts without writing an identifier to the report.
// The signed API tracer measures actual adapter invocations independently of these durable receipts.
async function receipts(id: string, deviceId: string, prompts: WorkPrompt[], operations: string[]) {
  const effects = await asSuperuser<{
    commands: number;
    operations: number;
    charges: number;
    matched: number;
    stopped: boolean;
  }>(
    `select
       (select count(*)::int from app.device_commands where work_session_id=$1 and kind='prompt') commands,
       (select count(*)::int from app.work_prompt_operations where work_session_id=$1 and operation_id=any($3::uuid[])) operations,
       (select count(*)::int from app.ai_usage_records where work_session_id=$1 and kind='work_zone') charges,
       (select count(distinct p.id)::int from app.work_prompts p
        join app.device_commands c on c.organization_id=p.organization_id and c.work_session_id=p.work_session_id
          and c.payload->>'promptId'=p.id::text and c.kind='prompt' and c.status='acked' and c.device_id=$2
        join app.audit_events a on a.organization_id=c.organization_id and a.session_id=c.work_session_id::text
          and a.action='work_prompt.dispatched' and a.result='success' and a.device_id=c.device_id
          and a.resource_id::text=p.id::text and a.actor_id=p.author_user_id and a.metadata->>'operationId'=p.operation_id::text
        join app.ai_usage_records u on u.organization_id=p.organization_id and u.work_session_id=p.work_session_id
          and u.kind='work_zone' and u.requester_user_id=p.author_user_id and u.subject_id::text=a.metadata->>'attemptId'
        join app.usage_attempts r on r.organization_id=u.organization_id and r.ledger_id=u.id and r.state='settled'
          and r.grant_id::text=a.metadata->>'attemptId' and r.ordinal=1 and r.producer='work_zone'
        where p.work_session_id=$1 and p.id=any($4::uuid[])) matched,
       exists(select from app.device_commands where work_session_id=$1 and device_id=$2
         and kind='session.stop' and status='acked') stopped`,
    [id, deviceId, operations, prompts.map((p) => p.id)],
  );
  return effects.rows[0];
}

test("two members queue, reconnect and recover one authorized transcript", async ({ browser }) => {
  await together(browser, async (scene) => {
    const { admin, owner, member, host, peer, cleanup } = scene;
    const device = await startReplayDevice(admin, randomUUID().slice(0, 8));
    cleanup.push(device.stop);
    await project(scene, device, [
      [member, G.QUEUE],
      [member, G.REORDER_QUEUE],
      [owner, G.QUEUE],
    ]);
    const { id, operationId, body } = await requestHost(scene, device);
    let archived = false;
    cleanup.push(async () => {
      if (!archived) expect((await admin.post(`${sessions}/${id}/archive`, { data: {} })).ok()).toBe(true);
    });
    const url = `${BASE_URL}/work-zone/${id}`;
    await peer.bringToFront();
    await expect(peer).toHaveURL(url, { timeout });
    await status(peer, "running");
    const counts = observe(host, id);
    await host.goto(url);
    await status(host, "running");
    await expect.poll(() => counts.joins, { timeout }).toBeGreaterThan(0);
    await see(host, member, "Controlling");
    const first = (await detail(peer, id)).prompts[0]!;
    expect(first.operationId === operationId && first.authorUserId === member && first.body === body).toBe(
      true,
    );
    const initial = await checkpoint(peer, id, first.id, prefix);
    await expect(host.getByTestId("assistant-message")).toHaveText(prefix, { timeout });
    const old = `previous${randomUUID().replaceAll("-", "")}`;
    const edited = `current${randomUUID().replaceAll("-", "")}`;
    const second = await submit(host, id, old);
    const third = await submit(peer, id, "Check the release date.");
    expect([second, third].every((p) => p.status === "queued")).toBe(true);
    const changes = await editQueue(scene, id, second, third, edited);
    const prompts = [first, second, third];
    const operations = [...prompts.map((p) => p.operationId!), ...changes];
    expect(new Set(operations).size).toBe(7);
    for (const page of [host, peer]) {
      const view = await detail(page, id);
      expect(
        view.session.deviceId === device.deviceId &&
          view.session.createdBy === member &&
          view.session.permissionMode === "default" &&
          view.session.runtime === "claude-code",
      ).toBe(true);
      expect(
        view.prompts.length === 3 &&
          view.prompts[1]?.id === second.id &&
          view.prompts[1].runNext &&
          view.prompts[2]?.id === third.id &&
          view.prompts[2].priority === "high",
      ).toBe(true);
    }

    // Hold the final while the second controller actually loses its socket. The signed host stays online.
    const before = { ...counts };
    await host.context().setOffline(true);
    let cut = 0;
    try {
      await expect.poll(() => counts.closes, { timeout }).toBeGreaterThan(before.closes);
      device.advance(1);
      cut = await checkpoint(peer, id, first.id, answer);
      expect(cut).toBeGreaterThan(initial);
      await visibleAnswers(peer, [answer], cut);
      // Without a connection the unfinished answer is withheld until the next read (use-live-session's `disconnect`):
      // the host shows neither the old prefix nor the text that the other controller already has.
      await expect(host.getByTestId("assistant-message")).toHaveCount(0);
    } finally {
      await host.context().setOffline(false);
    }
    await expect.poll(() => counts.joins, { timeout }).toBeGreaterThan(before.joins);
    await visibleAnswers(host, [answer], cut);
    await host.reload();
    await visibleAnswers(host, [answer], cut);
    await expect(host.getByTestId("timeline-queued").first()).toContainText(edited, { timeout });
    device.complete(1);
    for (const [turn, p] of [
      [2, second],
      [3, third],
    ] as const) {
      await checkpoint(peer, id, p.id, prefix);
      for (const page of [host, peer]) {
        const view = await detail(page, id);
        expect(view.prompts.filter((row) => row.status === "completed").length).toBe(turn - 1);
        expect(view.prompts.filter((row) => row.status === "running").length).toBe(1);
        expect(view.prompts[turn - 1]?.id === p.id && view.prompts[turn - 1]?.status === "running").toBe(
          true,
        );
      }
      device.advance(turn);
      device.complete(turn);
    }
    const cursors: number[][] = [];
    for (const page of [host, peer]) {
      await status(page, "idle");
      const view = await detail(page, id);
      const finals = view.events.filter((row) => row.event.type === "assistant.message");
      expect(view.assistantPrefixes?.items.length).toBe(0);
      expect(finals.length).toBe(3);
      expect(view.prompts.length).toBe(3);
      for (const [i, p] of view.prompts.entries()) {
        expect(
          p.id === prompts[i]!.id &&
            p.authorUserId === [member, owner, member][i] &&
            p.body === [body, edited, third.body][i] &&
            p.status === "completed" &&
            p.originSource === "web" &&
            p.originDeviceId === null &&
            p.executionDeviceId === device.deviceId &&
            p.requestedMode === "queue" &&
            p.executionMode === "queue" &&
            !!p.completedAt,
        ).toBe(true);
        const event = finals[i]!.event;
        expect(
          event.type === "assistant.message" && event.messageId === `${p.id}-replay` && event.text === answer,
        ).toBe(true);
      }
      cursors.push(finals.map((row) => row.seq));
      await visibleAnswers(page, [answer, answer, answer], finals[2]!.seq);
      await expect(page.getByTestId("prompt-bubble")).toHaveCount(3);
      await expect(page.getByTestId("timeline-queued")).toHaveCount(0);
      await expect(page.getByTestId("streaming-caret")).toHaveCount(0);
    }
    expect(cursors[0]).toEqual(cursors[1]);
    const ledger = () => receipts(id, device.deviceId, prompts, operations);
    const countsBefore = { commands: 3, operations: 7, charges: 3, matched: 3, stopped: false };
    await expect.poll(ledger, { timeout }).toEqual(countsBefore);
    await sessionActions(peer).press("Enter");
    await peer.getByRole(onPhone(peer) ? "button" : "menuitem", { name: "Archive session" }).press("Enter");
    await expect(peer.getByTestId("archive-session").getByRole("button", { name: "Cancel" })).toBeFocused();
    await peer.getByTestId("archive-session-submit").press("Enter");
    await expect(peer).toHaveURL(`${BASE_URL}/work-zone`, { timeout });
    archived = true;
    await expect.poll(ledger, { timeout }).toEqual({ ...countsBefore, stopped: true });
    const position = await archiveAndRead(peer, id, old, edited, second);
    expect(await archiveAndRead(host, id, old, edited, second)).toBe(position);
  });
});

// Headless tabs stay foregrounded. Exercise the same visibility event as a switch to another tab.
async function background(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (value ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

test("a role change clears cached actions before the next operation", async ({ browser }) => {
  await together(browser, async (scene) => {
    const { admin, host, peer, member, owner, cleanup } = scene;
    const tag = randomUUID().slice(0, 8);
    const device = await startFakeDevice(admin, { name: `Review ${tag}`, projectName: `review-${tag}` });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    await project(scene, device, [
      [owner, G.FULL_CONTROL],
      [owner, G.APPROVE],
      [owner, G.QUEUE],
      [member, G.DIFF_VIEW],
      [member, G.QUEUE],
    ]);
    const created = await admin.post(sessions, {
      data: {
        projectId: device.projectId,
        runtime: "codex",
        permissionMode: "default",
        visibility: { kind: "project" },
      },
    });
    expect(created.status()).toBe(200);
    const { id } = WorkSession.parse(await created.json());
    const path = `${sessions}/${id}`;
    let archived = false;
    cleanup.push(async () => {
      if (!archived) expect((await admin.post(`${path}/archive`, { data: {} })).ok()).toBe(true);
    });
    const assign = async (template: "viewer" | "collaborator", expectedRevision: number) => {
      const reply = await admin.put(`${path}/participants/${member}/template`, {
        data: { template, expectedRevision },
      });
      expect(reply.status()).toBe(200);
      const assigned = WorkSessionParticipant.parse(await reply.json());
      expect(
        assigned.userId === member &&
          assigned.sessionId === id &&
          assigned.template === template &&
          assigned.revision === expectedRevision + 1,
      ).toBe(true);
    };
    await assign("viewer", 0);
    for (const page of [host, peer]) {
      await page.goto(`${BASE_URL}/work-zone/${id}`);
      await status(page, "idle");
      await layout(page);
    }
    await inDetails(peer, async () => {
      await header(peer, "Follow").press("Enter");
      await expect(header(peer, "Unfollow")).toBeEnabled({ timeout });
    });
    await see(host, member, "Following");
    await background(peer, true);
    await see(host, member, "Away");
    await background(peer, false);
    await see(host, member, "Following");
    await peer.reload();
    await inDetails(peer, () => expect(header(peer, "Unfollow")).toBeEnabled({ timeout }));
    await see(host, member, "Following");
    const first = await submit(host, id, "Write a sample note.");
    const review = peer.getByTestId("approval-banner");
    await expect(review).toBeVisible({ timeout });
    await expect(review).toContainText("Waiting for");
    await expect(review.getByTestId("approve-once")).toHaveCount(0);
    const approval = (await detail(peer, id)).approvals.find((a) => a.status === "pending")!;
    expect(
      approval.canDecide === false &&
        approval.request.tool === "a tool" &&
        approval.request.summary === "Waiting for an authorized participant." &&
        !approval.request.paths.length &&
        !approval.request.browser,
    ).toBe(true);
    const decision = host.getByTestId("approval-banner");
    const approve = decision.getByTestId("approve-once");
    await expect(approve).toBeEnabled({ timeout });
    const actionable = (await detail(host, id)).approvals.find((a) => a.id === approval.id);
    expect(
      actionable?.canDecide === true &&
        actionable.status === "pending" &&
        actionable.request.tool === "Write" &&
        actionable.request.paths.length === 1 &&
        actionable.request.paths[0] === "notes/ocw-change-1.md",
    ).toBe(true);
    await expect(decision).toContainText("Write");
    await expect(review).not.toContainText("Write");
    await expect(review).not.toContainText("notes/ocw-change-1.md");
    await approve.press("Enter");
    for (const page of [host, peer]) await status(page, "idle");
    await expect(review).toHaveCount(0);
    const notices = await asSuperuser<{ waiting: number; completed: number; other: number }>(
      `select count(*) filter(where user_id=$2 and source_ref_id=$3 and split_part(dedupe_key,':',2)='waiting_approval')::int waiting,
        count(*) filter(where user_id=$2 and source_ref_id=$4 and split_part(dedupe_key,':',2)='prompt_completed')::int completed,
        count(*) filter(where user_id<>$2)::int other
       from app.notices where kind='work_session.follow' and link_ref_id=$1`,
      [id, member, approval.id, first.id],
    );
    expect(notices.rows).toEqual([{ waiting: 1, completed: 1, other: 0 }]);

    // Wait for the actual editor's new detail. Editing a slash command is
    // possible even when the current user is still a viewer.
    const [newAccess] = await Promise.all([
      peer.waitForResponse(
        async (r) => {
          if (r.url() !== API_URL + path || r.request().method() !== "GET" || r.status() !== 200)
            return false;
          const detail = WorkSessionDetail.safeParse(await r.json().catch(() => null)).data;
          return detail?.session.id === id && detail.viewerCan?.includes(G.PROMPT) === true;
        },
        { timeout },
      ),
      assign("collaborator", 1),
    ]);
    expect(newAccess.status()).toBe(200);
    const draft = "Write the follow-up.";
    await peer.bringToFront();
    await expect(send(peer)).not.toHaveAttribute("title", "You can’t send a prompt in this session.", {
      timeout,
    });
    await composer(peer).focus();
    await expect(composer(peer)).toBeFocused();
    // The detail can arrive before the foreground subscription. Typing is
    // deliberately transient, so wait for the other reader in this session
    // and exercise actual keystrokes once the first one enables Send.
    await see(peer, owner, "Active");
    await composer(peer).press(draft[0]!);
    await expect(send(peer)).toBeEnabled({ timeout });
    await composer(peer).pressSequentially(draft.slice(1));
    await expect(composer(peer)).toHaveValue(draft);
    await see(host, member, "Typing");
    await composer(peer).blur();
    await see(host, member, "Following");
    const prompts = `${API_URL}${path}/prompts`;
    const release = Promise.withResolvers<void>();
    let submitted = 0;
    await peer.route(prompts, async (route) => {
      if (route.request().method() === "POST") {
        submitted++;
        await release.promise;
      }
      await route.continue();
    });
    const changed = peer.getByTestId("changed-file");
    const patch = peer.getByTestId("file-diff");
    // The header owns the branch and the footer the totals. A phone keeps both under the open Changes sheet.
    const footer = peer.getByTestId("session-footer");
    const branch = sessionHeader(peer).getByTestId("session-branch");
    const branchShown = async (shown: boolean) => {
      if (onPhone(peer)) return;
      if (shown) return expect(branch).toHaveText("main");
      await expect(branch).toHaveCount(0);
      await expect(footer.getByTestId("footer-diffstat")).toHaveCount(0);
    };
    const denied = "You don’t have permission to do that in this session.";
    try {
      // Hold only the transport. The real resolver receives the stale click after the role change.
      await send(peer).click();
      await expect.poll(() => submitted, { timeout }).toBe(1);
      if (onPhone(peer)) await openPhonePanel(peer, "changes");
      else await header(peer, "Changes").press("Enter");
      await expect(patch).toBeVisible({ timeout });
      await expect(changed).toHaveCount(1);
      await branchShown(true);
      await see(host, member, "Viewing diff");
      await assign("viewer", 2);
      await expect(peer.getByText("You can’t view changes in this session.", { exact: true })).toBeVisible({
        timeout,
      });
      await expect(patch).toHaveCount(0);
      await expect(changed).toHaveCount(0);
      await branchShown(false);
      await see(host, member, "Following");
      const restricted = await detail(peer, id);
      expect(
        restricted.viewerCan?.includes(G.VIEW) &&
          !restricted.viewerCan.includes(G.PROMPT) &&
          !restricted.viewerCan.includes(G.DIFF_VIEW) &&
          restricted.session.branch === null &&
          restricted.session.diffStat === null &&
          restricted.following,
      ).toBe(true);
      const refusal = peer.waitForResponse((r) => r.request().method() === "POST" && r.url() === prompts, {
        timeout,
      });
      release.resolve();
      const response = await refusal;
      expect(response.status()).toBe(403);
      expect(Id.safeParse((await response.json()).error?.denialId).success).toBe(true);
      // The access change cut the send, so the message waited in this browser, went out again and was refused. It stays
      // above the composer with the reason, for its author only.
      const held = peer.getByTestId("held-prompt");
      await expect(held).toHaveCount(1);
      await expect(held).toHaveAttribute("data-state", "failed", { timeout });
      await expect(held).toContainText(draft);
      await expect(held).toContainText(`Not sent: ${denied}`);
      await expect(host.getByTestId("held-prompt")).toHaveCount(0);
      await expect(host.getByText(denied, { exact: true })).toHaveCount(0);
      await expect(send(peer)).toBeDisabled();
      expect((await detail(host, id)).prompts.length).toBe(1);
      // A hidden diff refusal also publishes a private notice to a current reader. Isolate the
      // stale submission above so its visible receipt cannot be supplied by a second denial.
      expect((await peer.request.get(`${API_URL}${path}/diff`, { headers: origin })).status()).toBe(404);
      await assign("collaborator", 3);
      // A docked panel comes back with the right. A phone forgot its sheet, so the person opens it again.
      if (onPhone(peer)) await openPhonePanel(peer, "changes");
      await expect(patch).toBeVisible({ timeout });
      await expect(changed).toHaveCount(1);
      await branchShown(true);
      if (peer.viewportSize()!.width < 768) await peer.keyboard.press("Escape");
      else await header(peer, "Changes").press("Enter");
      await expect(patch).toHaveCount(0);
      // Nothing goes out by itself once the right is back: the author takes the message up again.
      await expect(held).toHaveAttribute("data-state", "failed");
      await held.getByRole("button", { name: "Edit message" }).click();
      await expect(held).toHaveCount(0);
      await expect(send(peer)).toBeEnabled({ timeout });
      await expect(composer(peer)).toHaveValue(draft);
      await expect(peer.getByTestId("prompt-bubble")).toHaveCount(1);
      const refused = submitted;
      const second = await submit(peer, id, draft);
      expect(second.authorUserId === member && submitted === refused + 1).toBe(true);
      await expect(review).toBeVisible({ timeout });
      await expect(review.getByTestId("approve-once")).toHaveCount(0);
      await approve.press("Enter");
      for (const page of [host, peer]) {
        await status(page, "idle");
        const done = await detail(page, id);
        expect(
          done.prompts.length === 2 &&
            done.prompts[0]?.id === first.id &&
            done.prompts[1]?.id === second.id &&
            done.prompts.every((p) => p.status === "completed") &&
            done.approvals.length === 2 &&
            done.approvals.every(
              (a) => a.status === "approved" && a.decidedBy === owner && a.decision === "once",
            ),
        ).toBe(true);
      }
    } finally {
      release.resolve();
      await peer.unroute(prompts);
    }
    await releaseFixtureCheckout(admin, id, device.deviceId);
    archived = true;
  });
});
