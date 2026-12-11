import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { shot } from "../tests/env";
import { type Actor, SAM } from "./actors";
import { exchange, freshPersonalAgent, samApi, screenChecks, tagOf } from "./agent-section";
import { listApprovalPolicies, proposeWorkZoneFromDm, seedApprovalMcp, setApprovalPolicy } from "./approvals";
import { postAs } from "./chat";
import type { FakeCellPlugin, TurnToolRequest } from "./fake-cell-plugin";

/**
 * Helpers for the 07.24 Approvals, Notices and Scheduled specs (plans 19, 33, 37, 40, 41, 42; AGS2-06). Every request is
 * made the way people and bots make it: Sam's messages through the REST API, the bot's tools through the fake cell's
 * directives (`[[call ocw_ask …]]`, `[[call ocw_notice …]]`, …), which post exactly the plugin's bodies so the real API
 * decides (D-10, D-19). Created ids are read from the fake cell's request logs (what the API answered the cell), never
 * from UI text. Locators use only the UI-SPEC test ids (outline § 3.11). Screens are reviewed with `reviewScreen`
 * (agent-section.ts: `screenChecks` in light and dark, then `captureReview`).
 */

const WAIT = { timeout: 20_000 };

/** Sam's API context (a developer member), his id and his only personal agent, recreated (with its first chat). */
export async function samWithFreshAgent(): Promise<{
  sam: APIRequestContext;
  samId: string;
  agent: { id: string; dmId: string };
}> {
  const { sam, samId } = await samApi();
  return { sam, samId, agent: await freshPersonalAgent(SAM, samId) };
}

/** A standard member who reads the channels a team bot asks in (07.24-40, UI-SPEC § 5.4 "Waiting for {name}."); her own
 * email, so automation-proposals' "Ana Pérez" (ana@ocw.test) keeps her name in a full run. */
export const ANA: Actor = { name: "Ana Ruiz", email: "ana-0724@ocw.test", password: "ana-e2e-password-123" };

/** The first request `log` gets after index `from` for `agentId` (polled: the cell logs it once the API answered). */
async function nextRequest(
  log: readonly TurnToolRequest[],
  from: number,
  agentId: string,
  what: string,
): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = log.slice(from).find((r) => r.sent.agentId === agentId);
        return found !== undefined;
      },
      { ...WAIT, message: `the fake cell's ${what} for ${agentId}` },
    )
    .toBe(true);
  const request = found as TurnToolRequest;
  expect(request.status, `${what}: ${JSON.stringify(request.body)}`).toBe(200);
  expect(request.body?.ok, `${what}: ${JSON.stringify(request.body)}`).toBe(true);
  return request;
}

/**
 * The agent asks Sam in `chatId` with buttons: Sam's message carries `[[call ocw_ask {question, options, allowOther}]]`,
 * the fake cell posts it to `POST /agent-channel/v1/questions` and the API posts the question card. Returns the ids the
 * API answered (the question and its card message).
 */
export async function askQuestion(
  sam: APIRequestContext,
  input: {
    cell: FakeCellPlugin;
    agentId: string;
    chatId: string;
    question: string;
    options: string[];
    allowOther?: boolean;
    says?: string;
  },
): Promise<{ questionId: string; cardMessageId: string }> {
  const args = {
    question: input.question,
    options: input.options,
    ...(input.allowOther !== undefined ? { allowOther: input.allowOther } : {}),
  };
  const from = input.cell.askRequests.length;
  await exchange(sam, input.chatId, `${input.says ?? "Ask me"} [[call ocw_ask ${JSON.stringify(args)}]]`);
  const { body } = await nextRequest(input.cell.askRequests, from, input.agentId, "ocw_ask");
  return { questionId: String(body?.questionId), cardMessageId: String(body?.cardMessageId) };
}

/**
 * The agent sends its owner (Sam) a notice from `chatId`: `[[call ocw_notice {text}]]` through the fake cell to
 * `POST /agent-channel/v1/notices`. Returns the notice id, or null when Sam muted agent notes (nothing was written).
 */
export async function sendNotice(
  sam: APIRequestContext,
  input: { cell: FakeCellPlugin; agentId: string; chatId: string; text: string; says?: string },
): Promise<string | null> {
  const from = input.cell.noticeRequests.length;
  await exchange(
    sam,
    input.chatId,
    `${input.says ?? "Tell me later"} [[call ocw_notice ${JSON.stringify({ text: input.text })}]]`,
  );
  const { body } = await nextRequest(input.cell.noticeRequests, from, input.agentId, "ocw_notice");
  return typeof body?.noticeId === "string" ? body.noticeId : null;
}

/** Sam's pending `tool.call` requests he decides (the 07.5 list). */
async function pendingCalls(sam: APIRequestContext): Promise<string[]> {
  const res = await sam.get("/api/v1/approvals?role=decider&status=pending&kinds=tool.call");
  expect(res.ok(), `pending tool calls: ${res.status()}`).toBe(true);
  return ((await res.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id);
}

/**
 * A pending action approval Sam decides himself: Northwind CRM (`seedApprovalMcp`) allowed for personal agents, its
 * `write_note` granted to Sam's agent (this replaces the agent's granted tools), an organization rule "Always ask the
 * requester" on it (`setApprovalPolicy`, reused when present), then a turn whose message carries
 * `[[call write_note …]]`. Returns the new request's id.
 */
export async function seedToolApproval(
  admin: APIRequestContext,
  sam: APIRequestContext,
  input: { agentId: string; chatId: string; note?: string },
): Promise<string> {
  const { serverId, safeName } = await seedApprovalMcp(admin);
  const tool = `${safeName}__write_note`;
  const allowed = await admin.patch(`/api/v1/mcp-servers/${serverId}`, { data: { personalAllowed: true } });
  expect(allowed.ok(), `Northwind CRM for personal agents: ${allowed.status()}`).toBe(true);
  const granted = await sam.patch(`/api/v1/agents/${input.agentId}/capabilities`, {
    data: { tools: [{ sourceKind: "mcp", sourceId: serverId, tool }] },
  });
  expect(granted.ok(), `grant ${tool}: ${granted.status()} ${await granted.text()}`).toBe(true);
  const rule = (await listApprovalPolicies(admin, "org")).find(
    (p) => p.toolPattern === tool && p.mode === "always" && p.approverKind === "requester",
  );
  if (!rule) {
    await setApprovalPolicy(admin, {
      scopeUnitId: null,
      toolPattern: tool,
      mode: "always",
      approverKind: "requester",
    });
  }
  const before = new Set(await pendingCalls(sam));
  const args = { text: input.note ?? `Invoice for September (${randomUUID().slice(0, 8)})` };
  await exchange(sam, input.chatId, `Save it [[call write_note ${JSON.stringify(args)}]]`);
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        id = (await pendingCalls(sam)).find((x) => !before.has(x));
        return id ?? "";
      },
      { ...WAIT, message: `a pending ${tool} request` },
    )
    .not.toBe("");
  return id as string;
}

/**
 * A pending memory proposal: `[[call ocw_memory_propose …]]` from `chatId`. By default it appends a unique line to the
 * person's own private memory (`personal`, decided by Sam himself, the one-person chat it must come from); pass `scope`
 * (a scope id from `seedMemory`, memory.ts) to propose into a shared one, decided by that scope's reviewers. Returns the
 * approval id the API answered the cell.
 */
export async function seedMemoryProposal(
  sam: APIRequestContext,
  input: {
    cell: FakeCellPlugin;
    agentId: string;
    chatId: string;
    scope?: string;
    path?: string;
    content?: string;
  },
): Promise<string> {
  const args = {
    scope: input.scope ?? "personal",
    path: input.path ?? "MEMORY.md",
    op: "append",
    content: input.content ?? `\n- Pumps: 3 plants (${randomUUID().slice(0, 8)})`,
  };
  const from = input.cell.memoryRequests.length;
  await exchange(sam, input.chatId, `Keep this [[call ocw_memory_propose ${JSON.stringify(args)}]]`);
  let approvalId: string | undefined;
  await expect
    .poll(
      () => {
        const done = input.cell.memoryRequests.slice(from).find((r) => r.route === "/memory/propose");
        approvalId = (done?.body as { approvalId?: string } | null)?.approvalId;
        return approvalId ?? "";
      },
      { ...WAIT, message: `the ocw_memory_propose approval id for ${input.agentId}` },
    )
    .not.toBe("");
  return approvalId as string;
}

/**
 * A pending Work Zone proposal from Sam's agent chat `dmId` (`proposeWorkZoneFromDm`, approvals.ts: the composer on
 * Sam's page, `[[call ocw_start_work_zone …]]`, the approval id the API answered the cell). Needs a fake device with a
 * project (`startFakeDevice`, work-zone-device.ts).
 */
export async function seedWorkZoneProposal(
  sam: Page,
  input: {
    cell: FakeCellPlugin;
    agentId: string;
    dmId: string;
    projectId: string;
    deviceId: string;
    prompt?: string;
  },
): Promise<string> {
  return proposeWorkZoneFromDm(sam, input.cell, {
    agentId: input.agentId,
    dmId: input.dmId,
    projectId: input.projectId,
    deviceId: input.deviceId,
    prompt: input.prompt ?? "Fix the rounding error in invoice totals.",
  });
}

/** A fixed entry at the top of the agent's chat list (UI-SPEC § 1): `agent-entry-<which>`. */
export function fixedEntry(page: Page, which: "approvals" | "notices" | "scheduled"): Locator {
  return page.getByTestId(`agent-entry-${which}`);
}

/** One item of the Approvals page by its id (`approval-item`, `data-id`: the request's or the question's id). */
export function inboxItem(page: Page, id: string): Locator {
  return page.locator(`[data-testid="approval-item"][data-id="${id}"]`);
}

/** One row of the Notices page by the notice's id (`notice-row`, `data-id`). */
export function noticeRow(page: Page, id: string): Locator {
  return page.locator(`[data-testid="notice-row"][data-id="${id}"]`);
}

/**
 * A team bot asks Sam in a channel thread (D-31: the asked person is the turn's human): Sam's root post mentions the bot
 * with `[[call ocw_ask …]]`, the fake cell posts it to `POST /agent-channel/v1/questions`, and the API posts the card in
 * the root's thread. Returns the ids the API answered and the root's id (the thread: `/chat/<channel>?thread=<root>`).
 */
export async function askInThread(
  sam: APIRequestContext,
  input: {
    cell: FakeCellPlugin;
    agentId: string;
    /** The bot's name, written as the @mention the structured mention stands for. */
    botName: string;
    channelId: string;
    question: string;
    options: string[];
    allowOther?: boolean;
  },
): Promise<{ questionId: string; cardMessageId: string; rootId: string }> {
  const args = {
    question: input.question,
    options: input.options,
    ...(input.allowOther !== undefined ? { allowOther: input.allowOther } : {}),
  };
  const from = input.cell.askRequests.length;
  const root = await postAs(
    sam,
    input.channelId,
    `@${input.botName} pick one for me [[call ocw_ask ${JSON.stringify(args)}]]`,
    {
      mentions: [{ kind: "agent", id: input.agentId }],
    },
  );
  const { body } = await nextRequest(input.cell.askRequests, from, input.agentId, "ocw_ask");
  return {
    questionId: String(body?.questionId),
    cardMessageId: String(body?.cardMessageId),
    rootId: root.id,
  };
}

/**
 * An agent run proposal (`automation.create`): `[[call ocw_reminder_create {kind: "agent_run", …}]]` from `chatId`, a
 * weekly run the owner approves (D-19). Returns the approval id the API answered the cell.
 */
export async function seedAutomationProposal(
  sam: APIRequestContext,
  input: { cell: FakeCellPlugin; agentId: string; chatId: string; name?: string },
): Promise<string> {
  const args = {
    kind: "agent_run",
    name: input.name ?? `Monday supplier check ${randomUUID().slice(0, 4)}`,
    prompt: "Check which supplier invoices are still unpaid and tell me.",
    when: { kind: "cron", cron: "0 9 * * 1", timeZone: "Europe/Madrid" },
  };
  const from = input.cell.reminderRequests.length;
  await exchange(
    sam,
    input.chatId,
    `Do this every week [[call ocw_reminder_create ${JSON.stringify(args)}]]`,
  );
  const { body } = await nextRequest(input.cell.reminderRequests, from, input.agentId, "ocw_reminder_create");
  expect(body?.status, `ocw_reminder_create: ${JSON.stringify(body)}`).toBe("proposed");
  return String(body?.approvalId);
}

/** The test-only expiry (07.24-15, `NODE_ENV=test` only): the question reads "No answer — expired" for everyone. */
export async function expireQuestion(api: APIRequestContext, questionId: string): Promise<void> {
  const res = await api.post(`/api/v1/test/questions/${questionId}/expire`);
  expect(res.status(), `expire ${questionId}: ${await res.text()}`).toBe(200);
  expect(((await res.json()) as { state: string }).state).toBe("expired");
}

/**
 * Expires every open question the caller's inbox holds (`GET /approvals-inbox`, then the test-only expire route), so a
 * test that counts the list or expects it empty does not see a question an earlier test (or project) left open.
 */
export async function clearOpenQuestions(api: APIRequestContext): Promise<void> {
  const res = await api.get("/api/v1/approvals-inbox");
  expect(res.ok(), `inbox: ${res.status()}`).toBe(true);
  const { items } = (await res.json()) as { items: Array<{ type: string; question?: { id: string } }> };
  for (const item of items)
    if (item.type === "question" && item.question) await expireQuestion(api, item.question.id);
}

/** Moves every open notice of the caller to Done (`POST /me/notices/clear-all`), so the Notices count starts at 0. */
export async function clearNotices(api: APIRequestContext): Promise<void> {
  const res = await api.post("/api/v1/me/notices/clear-all");
  expect(res.ok(), `clear notices: ${res.status()}`).toBe(true);
}

/**
 * One reviewed screen whose state lasts seconds (UI-SPEC § 3.4, § 5.4: "Already decided" / "Already answered" for 3 s,
 * a toast, a dialog mid-flow). The page must have called `page.clock.install()` before it navigated. The clock pauses
 * 100 ms ahead, so no page timer fires (the 3-second hold, the toast's dismissal); `screenChecks` runs in light and dark
 * and `shot` writes `<name>-<tag>.png` and `-dark.png` with the toast still up; then the clock resumes.
 *
 * axe yields between its rules with zero-delay `setTimeout`, which a paused clock never fires: for the checks only,
 * zero-delay timers run on a `MessageChannel` turn instead (every timer with a delay, the page's holds among them,
 * stays paused), then the page's own `setTimeout` is restored.
 */
export async function captureHeld(
  page: Page,
  name: string,
  opts: { root?: string; touch?: string | Locator | false } = {},
): Promise<void> {
  const tag = tagOf(test.info().project.name);
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 100);
  try {
    await page.evaluate(() => {
      const w = window as unknown as {
        setTimeout: typeof setTimeout;
        __ocwPausedSetTimeout?: typeof setTimeout;
      };
      if (w.__ocwPausedSetTimeout) return;
      const paused = w.setTimeout;
      w.__ocwPausedSetTimeout = paused;
      w.setTimeout = ((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (typeof cb === "function" && !(Number(ms) > 0)) {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            (cb as (...a: unknown[]) => void)(...args);
          };
          channel.port2.postMessage(null);
          return 0;
        }
        return paused(cb, ms, ...args);
      }) as typeof setTimeout;
    });
    try {
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await screenChecks(page, `${name} (${theme})`, opts);
      }
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as {
          setTimeout: typeof setTimeout;
          __ocwPausedSetTimeout?: typeof setTimeout;
        };
        if (w.__ocwPausedSetTimeout) w.setTimeout = w.__ocwPausedSetTimeout;
        delete w.__ocwPausedSetTimeout;
      });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await shot(page, `${name}-${tag}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `${name}-${tag}-dark`);
    await page.emulateMedia({ colorScheme: "light" });
  } finally {
    await page.clock.resume();
  }
}
