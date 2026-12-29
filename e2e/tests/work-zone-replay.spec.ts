import { type Browser, expect, type Page, type Request } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { ClientFrame, ServerFrame } from "../../packages/contracts/src/realtime";
import { WorkSession, WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { asSuperuser } from "../support/superuser";
import { grantPromptAction } from "../support/work-zone-actions";
import { startReplayDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject, setAudience } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
const prefix = "Café 🪷";
const answer = `${prefix} is ready.`;

// Count only control frames and stream positions. Never attach a frame or a response to a test.
function monitor(page: Page, id: string) {
  const seen = { subscriptions: 0, closes: 0, resyncs: 0, deliveries: 0, through: 0, resumedAfter: -1 };
  page.on("websocket", (socket) => {
    let active = false;
    socket.on("framesent", ({ payload }) => {
      if (!seen.resyncs || typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ClientFrame.safeParse(JSON.parse(payload)).data;
      if (frame?.op === "sub" && frame.topic === `ws:${id}` && frame.presence)
        seen.resumedAfter = frame.afterSeq ?? -1;
    });
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
      if (!frame || !("topic" in frame) || frame.topic !== `ws:${id}`) return;
      if (frame.op === "subscribed") {
        active = true;
        seen.subscriptions++;
      }
      if (frame.op === "resync") seen.resyncs++;
      if (frame.op === "ev" || frame.op === "eph") seen.deliveries++;
      if (frame.op === "ev") seen.through = Math.max(seen.through, frame.seq);
    });
    socket.on("close", () => {
      if (active) seen.closes++;
    });
  });
  return seen;
}

async function together(browser: Browser, run: (pair: Pair) => Promise<void>) {
  test.setTimeout(200_000);
  const tag = `${test.info().project.name}-${Date.now().toString(36)}`;
  const admin = await apiAs(ADMIN);
  const cleanup: (() => Promise<unknown>)[] = [() => admin.dispose()];
  try {
    const reader = await ensureMember(admin, SAM, "developer");
    const rule = await grantPromptAction(admin, await userIdOf(admin), G.QUEUE);
    cleanup.push(async () =>
      expect((await admin.delete(`/api/v1/permission-rules/${rule}`)).ok()).toBe(true),
    );
    const device = await startReplayDevice(admin, tag);
    cleanup.push(device.stop);
    const team = await createTeamProject(admin, { name: `Replay ${tag}`, members: [{ userId: reader }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        visibility: { kind: "project" },
      },
    });
    expect(created.ok(), "start shared session").toBe(true);
    const id = WorkSession.parse(await created.json()).id;
    const path = `/api/v1/work-sessions/${id}`;
    cleanup.push(async () => expect((await admin.post(`${path}/archive`, { data: {} })).ok()).toBe(true));
    const open = async (actor: Actor) => {
      const { page, context } = await openAs(browser, actor, test.info().project.name);
      cleanup.push(() => context.close());
      const seen = monitor(page, id);
      await page.goto(`${BASE_URL}/work-zone/${id}`);
      await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
      await expect.poll(() => seen.subscriptions, { timeout }).toBeGreaterThan(0);
      return { page, seen };
    };
    const live = await open(ADMIN);
    const peer = await open(SAM);
    const detail = async () => {
      const result = await admin.get(path);
      expect(result.ok(), "current session read").toBe(true);
      return WorkSessionDetail.parse(await result.json());
    };
    const disconnect = async () => {
      const before = peer.seen.closes;
      await peer.page.context().setOffline(true);
      await expect.poll(() => peer.seen.closes, { timeout }).toBeGreaterThan(before);
    };
    await run({
      owner: live.page,
      reader: peer.page,
      seen: peer.seen,
      through: () => live.seen.through,
      device,
      detail,
      disconnect,
      path,
      revoke: async () => {
        await setAudience(admin, id, { kind: "owner" });
      },
    });
  } finally {
    let failed = false;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failed = true;
      });
    expect.soft(failed, "clean up both readers, session, team, device and rule").toBe(false);
  }
}

type Pair = {
  owner: Page;
  reader: Page;
  seen: ReturnType<typeof monitor>;
  through(): number;
  device: Awaited<ReturnType<typeof startReplayDevice>>;
  detail(): Promise<WorkSessionDetail>;
  disconnect(): Promise<void>;
  revoke(): Promise<void>;
  path: string;
};

async function committed(pair: Pair, text: string, interrupted = false) {
  let cut = 0;
  await expect
    .poll(
      async () => {
        const detail = await pair.detail();
        const items = detail.assistantPrefixes?.items;
        const part = items?.[0];
        if (
          !part ||
          items?.length !== 1 ||
          part.start !== 0 ||
          part.text !== text ||
          part.highWater !== Buffer.byteLength(text) ||
          part.end !== part.highWater ||
          part.interrupted !== interrupted ||
          part.lastSeq > detail.lastSeq
        )
          return false;
        cut = part.lastSeq;
        return true;
      },
      {
        message: "prefix committed through the expected byte boundary",
        intervals: [200, 500, 1000],
        timeout: 90_000,
      },
    )
    .toBe(true);
  return cut;
}

// Return only a predicate to the runner, even on failure.
async function rendered(page: Page, expected: string[], seq?: number) {
  await expect
    .poll(
      () =>
        page
          .getByTestId("assistant-message")
          .evaluateAll(
            (rows, args) =>
              rows.length === args.expected.length &&
              rows.every((row, i) => row.textContent?.trim() === args.expected[i]) &&
              (!args.seq || rows.at(-1)?.getAttribute("data-answer-seq") === String(args.seq)),
            { expected, seq },
          ),
      { message: "one rendered row per answer at the committed position", timeout },
    )
    .toBe(true);
}

async function submit(page: Page) {
  await page.getByTestId("composer").fill("Review the sample.");
  await page.getByTestId("send-prompt").click();
}

// Hold a real reply until the writer has edited the next draft. Keep request and response data private.
async function editWhileSending(pair: Pair, text: string, next: string) {
  const { owner, path } = pair;
  const url = `${API_URL}${path}/${text.startsWith("/") ? "commands" : "prompts"}`;
  const input = owner.getByTestId("composer");
  const send = owner.getByTestId("send-prompt");
  const release = Promise.withResolvers<void>();
  let held = false;
  await owner.route(
    url,
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
      try {
        held = true;
        await release.promise;
        await route.fulfill({ response });
      } finally {
        await response.dispose();
      }
    },
    { times: 1 },
  );
  const reply = owner.waitForResponse((r) => r.url() === url && r.request().method() === "POST", { timeout });
  try {
    await input.fill(text);
    await send.click();
    await expect.poll(() => held, { timeout }).toBe(true);
    await expect(send).toBeDisabled();
    await expect(input).toBeEditable();
    if (text === next) await input.fill("Another draft");
    await input.fill(next);
  } finally {
    release.resolve();
  }
  expect((await reply).ok()).toBe(true);
  await expect(send.locator(".animate-spin")).toHaveCount(0, { timeout });
  expect((await input.inputValue()) === next, "the later draft survived the reply").toBe(true);
}

test("disconnect mid-answer and reopen on the committed prefix", async ({ browser }) => {
  await together(browser, async (pair) => {
    const { owner, reader, device, seen, path } = pair;
    const url = `${API_URL}${path}/prompts`;
    let first = "";
    const posts: Request[] = [];
    let accepted = false;
    owner.on("request", (request) => {
      if (request.url() === url && request.method() === "POST") posts.push(request);
    });
    await owner.route(
      url,
      async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        first = route.request().postDataJSON().operationId;
        const result = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
        accepted = result.ok();
        await result.dispose();
        return route.abort("connectionreset");
      },
      { times: 1 },
    );
    const dropped = owner.waitForEvent("requestfailed", (request) => request.url() === url);
    await submit(owner);
    await dropped;
    await owner.unroute(url);
    expect(accepted, "the server accepted the first request").toBe(true);
    const original = await committed(pair, prefix);
    // The message whose reply was lost waits in this browser and goes out again by itself, once, as the same operation.
    await expect.poll(() => posts.length, { timeout }).toBe(2);
    const retry = posts[1]!;
    expect(!!first && retry.postDataJSON().operationId === first, "retry of the same intent").toBe(true);
    expect((await retry.response())?.ok(), "recover the accepted operation").toBe(true);
    await expect(owner.getByTestId("held-prompt")).toHaveCount(0, { timeout });
    await rendered(reader, [prefix]);
    await pair.disconnect();
    const deliveries = seen.deliveries;
    device.advance(1, true);
    const cut = await committed(pair, answer);
    const long = await pair.detail();
    expect(cut - original).toBeGreaterThan(1500);
    expect(long.events.length).toBe(1500);
    expect((long.events[0]?.seq ?? 0) > original).toBe(true);
    await expect.poll(pair.through, { timeout }).toBeGreaterThanOrEqual(cut);
    await rendered(owner, [answer], cut);
    expect(seen.deliveries).toBe(deliveries);
    await reader.context().setOffline(false);
    await expect.poll(() => seen.resyncs, { timeout }).toBeGreaterThan(0);
    await rendered(reader, [answer], cut);
    await expect.poll(() => seen.resumedAfter, { timeout }).toBe(long.lastSeq);
    // Keep this reader subscribed. A fresh page still has to reopen at the same long prefix.
    const reopened = await reader.context().newPage();
    await reopened.goto(reader.url());
    await rendered(reopened, [answer], cut);
    await reopened.close();
    device.complete(1);
    await expect.poll(async () => (await pair.detail()).session.status, { timeout }).toBe("idle");
    const final = await pair.detail();
    const messages = final.events.filter((row) => row.event.type === "assistant.message");
    expect(final.prompts.length).toBe(1);
    expect(final.prompts[0]?.status).toBe("completed");
    expect(messages.length).toBe(1);
    expect(final.assistantPrefixes?.items.length).toBe(0);
    const seq = messages[0]!.seq;
    expect(seq).toBeGreaterThan(cut);
    for (const page of [owner, reader]) {
      await rendered(page, [answer], seq);
      await expect(page.getByTestId("streaming-caret")).toHaveCount(0);
    }
    expect(posts.length).toBe(2);
    const receipt = await asSuperuser<{ receipts: number; executions: number }>(
      `select (select count(*)::int from app.work_prompt_operations
          where work_session_id=$1 and operation_id=$2 and verb='submit') receipts,
        (select count(*)::int from app.device_commands
          where work_session_id=$1 and kind='prompt' and status='acked') executions`,
      [final.session.id, first],
    );
    expect(receipt.rows).toEqual([{ receipts: 1, executions: 1 }]);

    await editWhileSending(pair, "Review a second sample.", "Keep this draft.");
    const next = await committed(pair, prefix);
    expect(next).toBeGreaterThan(seq);
    await rendered(reader, [answer, prefix], next);
    device.advance(2);
    const checkpoint = await committed(pair, answer);
    expect(checkpoint).toBeGreaterThan(next);
    await rendered(reader, [answer, answer], checkpoint);
    device.complete(2);
    await expect.poll(async () => (await pair.detail()).session.status, { timeout }).toBe("idle");
    const replies = (await pair.detail()).events.filter((row) => row.event.type === "assistant.message");
    expect(replies.length).toBe(2);
    const last = replies[1]!.seq;
    expect(last).toBeGreaterThan(checkpoint);
    await expect.poll(() => seen.through, { timeout }).toBeGreaterThanOrEqual(last);
    for (const page of [owner, reader]) {
      await rendered(page, [answer, answer], last);
      await expect(page.getByTestId("streaming-caret")).toHaveCount(0);
    }
    await editWhileSending(pair, "/config", "A draft after a command.");
    await editWhileSending(pair, "/config", "/config");
    expect(posts.length).toBe(3);
    for (const page of [owner, reader]) {
      await page.reload();
      await rendered(page, [answer, answer], last);
    }
  });
});

test("interruption survives reload and a reader removed offline gets no missed output", async ({
  browser,
}) => {
  await together(browser, async (pair) => {
    const { owner, reader, device, seen, path } = pair;
    await submit(owner);
    const cut = await committed(pair, prefix);
    await rendered(reader, [prefix]);
    await pair.disconnect();
    await owner.getByTestId("interrupt").click({ timeout });
    expect(await committed(pair, prefix, true)).toBe(cut);
    await reader.context().setOffline(false);
    for (const page of [owner, reader]) {
      await rendered(page, [prefix], cut);
      await expect(page.getByTestId("answer-interrupted")).toBeVisible({ timeout });
      await expect(page.getByTestId("streaming-caret")).toHaveCount(0);
    }
    await reader.reload();
    await rendered(reader, [prefix], cut);
    await expect(reader.getByTestId("answer-interrupted")).toBeVisible({ timeout });
    await expect(owner.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
    await submit(owner);
    await rendered(reader, [prefix, prefix]);
    await expect
      .poll(
        async () => {
          const items = (await pair.detail()).assistantPrefixes?.items ?? [];
          return (
            items.length === 2 &&
            items.some((row) => !row.interrupted && row.text === prefix && row.firstSeq > cut)
          );
        },
        { timeout },
      )
      .toBe(true);
    await pair.disconnect();
    const deliveries = seen.deliveries;
    await pair.revoke();
    device.advance(2);
    await expect
      .poll(
        async () =>
          (await pair.detail()).assistantPrefixes?.items.some(
            (row) => !row.interrupted && row.text === answer && row.end === Buffer.byteLength(answer),
          ),
        { timeout },
      )
      .toBe(true);
    device.complete(2);
    await rendered(owner, [prefix, answer]);
    await expect.poll(async () => (await pair.detail()).session.status, { timeout }).toBe("idle");
    await reader.context().setOffline(false);
    await expect(
      reader.getByTestId("session-access-lost").or(reader.getByText("Session not found", { exact: true })),
    ).toBeVisible({ timeout });
    await expect(reader.getByTestId("assistant-message")).toHaveCount(0);
    await expect(reader.getByTestId("composer")).toHaveCount(0);
    const denied = await reader.request.get(`${API_URL}${path}`, { headers: { origin: BASE_URL } });
    expect(denied.status()).toBe(404);
    expect(seen.deliveries).toBe(deliveries);
  });
});
