import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { ADMIN, API_URL } from "../tests/env";
import { expectNoSeriousA11y } from "./a11y";
import { type Actor, apiAs, ensureMember, SAM } from "./actors";
import { waitBotReady, waitRun } from "./automations";
import { cellToken, freshPersonalBot } from "./bot-tools";
import { postAs } from "./chat";
import { type FakeCellOptions, FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";
import { endInterview } from "./interview-seed";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets, unnamedControls } from "./layout";
import { asSuperuser } from "./superuser";

/**
 * Helpers for the Agent section specs (07.23, e2e/tests/agent-section.spec.ts): a member's personal agents created
 * through the API, chats seeded with the fake cell's answers, the review step every `0723-*` screen goes through, and
 * the websocket frames a page received. Everything goes through the REST API as the signed-in person (the API decides);
 * only the list's date groups are seeded as the e2e superuser (`last_activity_at`, which no API moves back in time).
 */

/**
 * The member's only personal agent, recreated (no chats from an earlier run), and its first chat (its DM). A normal
 * agent unless `{ interview: "running" }` (see `freshPersonalBot`).
 */
export async function freshPersonalAgent(
  user: Actor,
  userId: string,
  opts: { interview?: "running" } = {},
): Promise<{ id: string; dmId: string }> {
  return freshPersonalBot(user, userId, opts);
}

/** What the fake cell answers in an agent chat: the message it got, so a reply proves which message it read. */
export const agentReply = (m: MentionPayload) => `On it: ${m.message.text}`;

/** The section's chat id in the current URL (`/agent/<botId>/c/<chatId>`), or null. */
export function chatIdOf(page: Page): string | null {
  return new URL(page.url()).pathname.match(/^\/agent\/[0-9a-f-]{36}\/c\/([0-9a-f-]{36})$/)?.[1] ?? null;
}

/** The agent's messages in the open chat containing `text`. */
export function agentMessages(page: Page, text: string): Locator {
  return page.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: text });
}

/** Types `text` in the open composer, sends it, and waits for the agent's reply to that very message. */
export async function sendAndAwaitReply(page: Page, text: string): Promise<void> {
  await send(page, text);
  await expect(agentMessages(page, `On it: ${text}`).last()).toBeVisible({ timeout: 20_000 });
}

/** Types `text` in the open composer and sends it. */
export async function send(page: Page, text: string): Promise<void> {
  const box = page.getByTestId("composer");
  await box.click();
  await box.fill(text);
  await box.press("Enter");
}

// ---------------------------------------------------------------- the 0723 review step

/** `390` or `1440`, the width of the Playwright project. */
export const tagOf = (project: string) => (project === "mobile" ? "390" : "1440");

/**
 * One reviewed screen (AGS-08, UI-SPEC § Screenshots): in light and in dark, axe finds nothing serious under `root`,
 * every visible control has a name, nothing scrolls sideways and (below 1024) every control under `touch` (default: the
 * Agent section; the app shell's own top bar is not this phase's; `false` only where the screen holds no control of this
 * phase's, logged in deferred-items.md) is a 44 px target; then `captureReview` saves `<name>-<tag>.png` and `-dark.png`.
 */
export async function reviewScreen(
  page: Page,
  name: string,
  opts: { root?: string; touch?: string | Locator | false; skipChecks?: boolean } = {},
): Promise<void> {
  const tag = tagOf(test.info().project.name);
  if (!opts.skipChecks) {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await screenChecks(page, `${name} (${theme})`, opts);
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await captureReview(page, `${name}-${tag}`);
}

/** The invariants of one screen (no screenshot): axe, names, no sideways scroll, touch targets below 1024. */
export async function screenChecks(
  page: Page,
  label: string,
  opts: { root?: string; touch?: string | Locator | false } = {},
): Promise<void> {
  const root = opts.root ?? "body";
  await expectNoSeriousA11y(page, root);
  expect.soft(await unnamedControls(page), `${label}: controls without an accessible name`).toEqual([]);
  await expectNoSidewaysScroll(page, label);
  if (opts.touch === false) return;
  await expectTouchTargets(page, opts.touch ?? (root === "body" ? '[data-testid="agent-section"]' : root));
}

// ---------------------------------------------------------------- agents and chats through the API

export interface AgentRef {
  id: string;
  dmId: string;
  name: string;
}

/** Sam's API context with Sam a developer member, and Sam's id. */
export async function samApi(): Promise<{ sam: APIRequestContext; samId: string }> {
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  return { sam: await apiAs(SAM), samId };
}

/** Deletes every personal agent of the member (their chats leave every list). */
export async function removePersonalAgents(api: APIRequestContext, userId: string): Promise<void> {
  const listed = (await (await api.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; scope: string; ownerUserId: string | null }>;
  };
  for (const a of listed.agents.filter((x) => x.scope === "personal" && x.ownerUserId === userId)) {
    expect((await api.delete(`/api/v1/agents/${a.id}`)).ok(), `delete agent ${a.id}`).toBe(true);
  }
}

/**
 * Sam's only personal agent, recreated and named `name` in `color` (the owner's `PATCH /agents/:id`). A normal agent
 * unless `{ interview: "running" }` (see `freshPersonalBot`).
 */
export async function freshNamedAgent(
  sam: APIRequestContext,
  samId: string,
  name: string,
  color: string,
  opts: { interview?: "running" } = {},
): Promise<AgentRef> {
  const agent = await freshPersonalBot(SAM, samId, opts);
  await styleAgent(sam, agent.id, name, color);
  return { ...agent, name };
}

/**
 * Another personal agent of Sam's (under the organization's cap of 3), named and coloured. A normal agent: its
 * interview is ended right after the create (`endInterview`), unless `{ interview: "running" }`.
 */
export async function addAgent(
  sam: APIRequestContext,
  name: string,
  color: string,
  opts: { interview?: "running" } = {},
): Promise<AgentRef> {
  const res = await sam.post("/api/v1/agents/personal", {
    data: { name, instructions: "Answer briefly.", modelProvider: "mock", modelId: "mock-1" },
  });
  expect(res.ok(), `create agent ${name}: ${res.status()}`).toBe(true);
  const body = (await res.json()) as { agent: { id: string }; dmId: string };
  if (opts.interview !== "running") await endInterview(body.agent.id);
  await styleAgent(sam, body.agent.id, name, color);
  return { id: body.agent.id, dmId: body.dmId, name };
}

async function styleAgent(sam: APIRequestContext, id: string, name: string, color: string): Promise<void> {
  const res = await sam.patch(`/api/v1/agents/${id}`, { data: { name, color } });
  expect(res.ok(), `name ${name}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** A fake cell that acks every bot, answers every turn with `agentReply` (no turn suffixes) and reports it done. */
export async function startCell(opts: Partial<FakeCellOptions> = {}): Promise<FakeCellPlugin> {
  const token = cellToken();
  expect(token, "OCW_CELL_TOKEN").not.toBe("");
  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    autoDone: true,
    bareReplies: true,
    replyText: agentReply,
    ...opts,
  });
  await plugin.start();
  return plugin;
}

/** `POST /agents/:id/chats`: a chat created by its first message; its id. */
export async function newChat(sam: APIRequestContext, agentId: string, body: string): Promise<string> {
  const res = await sam.post(`/api/v1/agents/${agentId}/chats`, {
    data: { clientMessageId: `cm-${randomUUID()}`, body },
  });
  expect(res.ok(), `create chat: ${res.status()}`).toBe(true);
  return ((await res.json()) as { chat: { id: string } }).chat.id;
}

interface MessageRow {
  id: string;
  authorKind: string;
  body: string;
  origin?: { kind: string; refId: string | null; trigger?: string; name?: string | null } | null;
}

/** The newest top-level messages of a conversation (oldest first). */
export async function messagesOf(sam: APIRequestContext, chatId: string): Promise<MessageRow[]> {
  const res = await sam.get(`/api/v1/conversations/${chatId}/messages?limit=50`);
  expect(res.ok(), `messages of ${chatId}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { messages: MessageRow[] }).messages;
}

/** Waits until the chat holds at least `n` agent messages. */
export async function waitAgentMessages(sam: APIRequestContext, chatId: string, n = 1): Promise<void> {
  await expect
    .poll(async () => (await messagesOf(sam, chatId)).filter((m) => m.authorKind === "agent").length, {
      timeout: 20_000,
      message: `agent messages in ${chatId}`,
    })
    .toBeGreaterThanOrEqual(n);
}

/** The opening message is a real turn. Finish it before sending the prompt that
 * requests an approval so its response cannot be mistaken for that proposal. */
export async function answeredChat(
  cell: FakeCellPlugin,
  sam: APIRequestContext,
  agentId: string,
  text: string,
): Promise<string> {
  try {
    await waitBotReady(sam, agentId);
    const id = await newChat(sam, agentId, text);
    await waitAgentMessages(sam, id);
    return id;
  } catch (error) {
    await cell.stop();
    throw error;
  }
}

/** Sends `body` in the chat as Sam and waits for the agent's answer (the fake cell must run). */
export async function exchange(sam: APIRequestContext, chatId: string, body: string): Promise<void> {
  const before = (await messagesOf(sam, chatId)).filter((m) => m.authorKind === "agent").length;
  await postAs(sam, chatId, body);
  await waitAgentMessages(sam, chatId, before + 1);
}

/** The owner's `PATCH /agent-chats/:id` (title and emoji set this way are the owner's for good). */
export async function updateChat(
  sam: APIRequestContext,
  chatId: string,
  data: { title?: string; emoji?: string; pinned?: boolean; archived?: boolean },
): Promise<void> {
  const res = await sam.patch(`/api/v1/agent-chats/${chatId}`, { data });
  expect(res.ok(), `update chat ${chatId}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** Every chat of the agent (pinned first, then by activity), archived ones only with `archived`. */
export async function chatsOf(
  sam: APIRequestContext,
  agentId: string,
  archived = false,
): Promise<
  Array<{
    id: string;
    title: string;
    emoji: string;
    titleSource: string;
    openedByAgent: boolean;
    unread: boolean;
  }>
> {
  const res = await sam.get(`/api/v1/agents/${agentId}/chats?archived=${archived}`);
  expect(res.ok(), `chats of ${agentId}: ${res.status()}`).toBe(true);
  const body = (await res.json()) as { pinned: never[]; chats: never[] };
  return [...body.pinned, ...body.chats];
}

/**
 * Moves a chat's last activity back by `interval` (a PostgreSQL interval, e.g. `3 days`), so the list files it under
 * Previous 7 days or Older. As the e2e superuser on the isolated database: no API moves activity into the past.
 */
export async function ageChat(chatId: string, interval: string): Promise<void> {
  const res = await asSuperuser(
    "update app.agent_chats set last_activity_at = now() - $2::interval where conversation_id = $1",
    [chatId, interval],
  );
  expect(res.rowCount, `age chat ${chatId}`).toBe(1);
}

/** Marks every chat with the agent read (`POST /agents/:id/chats/read-all`). */
export async function readAll(sam: APIRequestContext, agentId: string): Promise<void> {
  const res = await sam.post(`/api/v1/agents/${agentId}/chats/read-all`);
  expect(res.ok(), `read all: ${res.status()}`).toBe(true);
}

/** Marks the chat unread from its newest agent message (`POST /conversations/:id/unread`). */
export async function markUnread(sam: APIRequestContext, chatId: string): Promise<void> {
  const last = (await messagesOf(sam, chatId)).filter((m) => m.authorKind === "agent").at(-1);
  expect(last, `an agent message in ${chatId}`).toBeTruthy();
  const res = await sam.post(`/api/v1/conversations/${chatId}/unread`, { data: { messageId: last?.id } });
  expect(res.ok(), `mark unread: ${res.status()}`).toBe(true);
}

/**
 * A personal automation of `agentId` into its chats (`dmDelivery` `new_chat`: a new chat each run; `same`: the first
 * chat), every day at 8:00, run once now and answered by the fake cell; the automation's id.
 */
export async function runDmAutomation(
  sam: APIRequestContext,
  agentId: string,
  name: string,
  dmDelivery: "new_chat" | "same",
): Promise<string> {
  await waitBotReady(sam, agentId);
  const res = await sam.post("/api/v1/automations", {
    data: {
      name,
      agentId,
      instructions: "Summarise what needs me today.",
      trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
      target: { kind: "dm" },
      dmDelivery,
      maxRunsPerDay: 24,
    },
  });
  expect(res.status(), `create automation ${name}: ${await res.text()}`).toBe(201);
  const id = ((await res.json()) as { automation: { id: string } }).automation.id;
  await runAutomation(sam, id);
  return id;
}

/** Run now, answered by the fake cell (the run reads Done). */
export async function runAutomation(sam: APIRequestContext, id: string): Promise<void> {
  const run = await sam.post(`/api/v1/automations/${id}/run`);
  expect(run.status(), `run ${id}: ${await run.text()}`).toBe(202);
  const runId = ((await run.json()) as { runId: string }).runId;
  await waitRun(sam, id, runId, (r) => r.status === "answered");
}

/** Deletes every automation of the organization (the admin's `scope=all` list), so earlier runs never leak in. */
export async function clearAllAutomations(): Promise<void> {
  const admin = await apiAs(ADMIN);
  try {
    const res = await admin.get("/api/v1/automations?scope=all");
    expect(res.ok(), "list automations").toBe(true);
    const { automations } = (await res.json()) as { automations: Array<{ id: string }> };
    for (const a of automations) {
      expect((await admin.delete(`/api/v1/automations/${a.id}`)).status(), `delete ${a.id}`).toBe(204);
    }
  } finally {
    await admin.dispose();
  }
}

// ---------------------------------------------------------------- realtime frames

/**
 * Every text frame the page's websockets receive from now on (attach before the page connects: before `goto`). The
 * spec scans them for names that must never travel on realtime (UI-SPEC § 5.6, Pitfall 10).
 */
export function recordFrames(page: Page): string[] {
  const frames: string[] = [];
  page.on("websocket", (ws) => {
    ws.on("framereceived", (f) => {
      if (typeof f.payload === "string") frames.push(f.payload);
    });
  });
  return frames;
}

/** Every `origin` object carried by the frames (any depth), as parsed JSON. */
export function originsIn(frames: readonly string[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "origin" && x && typeof x === "object") out.push(x as Record<string, unknown>);
        walk(x);
      }
    }
  };
  for (const f of frames) {
    try {
      walk(JSON.parse(f));
    } catch {
      /* not JSON: not a realtime event */
    }
  }
  return out;
}

/** The stored state of a bot turn (no API reads a turn row back): its stop and done times. */
export async function turnRow(eventId: string): Promise<{ stopped_at: Date | null; done_at: Date | null }> {
  const res = await asSuperuser<{ stopped_at: Date | null; done_at: Date | null }>(
    "select stopped_at, done_at from app.agent_turns where event_id = $1",
    [eventId],
  );
  expect(res.rowCount, `turn ${eventId}`).toBe(1);
  return res.rows[0] as { stopped_at: Date | null; done_at: Date | null };
}

/** How many `agent_chat_title` usage records the chat has (one per answered titler call). */
export async function titleCalls(chatId: string): Promise<number> {
  const res = await asSuperuser<{ n: number }>(
    "select count(*)::int as n from app.ai_usage_records where subject_id = $1 and kind = 'agent_chat_title'",
    [chatId],
  );
  return res.rows[0]?.n ?? 0;
}
