import { type APIRequestContext, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * ADR-0175: failures and thinking in the Work Zone timeline, in the real app at 1440 and 390, light and dark. The fake
 * runtime never fails a tool, so a real session's detail is answered with events as the API stores them: a command, a
 * file tool, a tool of no named kind and a connector that failed, one failure in a group, and a long turn of thoughts
 * and tools.
 */

const TESS: Actor = { name: "Tess Outcomes", email: "tess-wzto@ocw.test", password: "tess-e2e-password-123" };
const CALL = "c0000000-0000-4000-8000-000000000001";
const LONG_THOUGHT = `The build fails on one test only.\n\n${"I compare the two snapshots line by line. ".repeat(12)}The clock is the difference.`;

let admin: APIRequestContext;
let tess: APIRequestContext;
let device: FakeDeviceHandle | null = null;
let context: BrowserContext | null = null;
let sessionId = "";

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const run = `${test.info().project.name}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  await ensureMember(admin, TESS, "developer");
  tess = await apiAs(TESS);
  device = await startFakeDevice(tess, { name: `E2E Outcomes ${run}`, projectName: `wzto-${run}` });
  const created = await tess.post("/api/v1/work-sessions", {
    data: {
      projectId: device.projectId,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      title: "Fix the failing build",
      prompt: "Find out why the build fails and fix it",
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  sessionId = ((await created.json()) as { id: string }).id;
  await expect
    .poll(
      async () =>
        (
          (await (await tess.get(`/api/v1/work-sessions/${sessionId}`)).json()) as {
            session: { status: string };
          }
        ).session.status,
      { timeout: 60_000 },
    )
    .toBe("idle");
});

test.afterAll(async () => {
  await context?.close().catch(() => undefined);
  if (sessionId)
    await tess?.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} }).catch(() => null);
  await device?.stop().catch(() => undefined);
  await tess?.dispose();
  await admin?.dispose();
});

type Event = Record<string, unknown>;
let id = 0;
/** One tool, as the shared timeline stores it: its kind and its outcome. */
const tool = (name: string, ok = true): Event[] => {
  const toolUseId = `tool_${(++id).toString(16).padStart(32, "0")}`;
  return [
    { type: "tool.started", toolUseId, name, summary: "Tool started" },
    { type: "tool.completed", toolUseId, ok, summary: ok ? "Tool completed" : "Tool failed" },
  ];
};
const command = (exitCode: number): Event[] => {
  const commandId = `d0000000-0000-4000-8000-${(++id).toString(16).padStart(12, "0")}`;
  return [
    { type: "command.started", commandId, origin: "codex", summary: "Command started" },
    { type: "command.completed", commandId, origin: "codex", exitCode, ok: exitCode === 0 },
  ];
};

/** Answers the session's detail with one turn made of `work`. */
async function show(page: Page, work: (promptId: string) => Event[], running: boolean) {
  const url = new RegExp(`/api/v1/work-sessions/${sessionId}(\\?.*)?$`);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      session: object;
      events: Array<{ seq: number }>;
      prompts: Array<{ id: string } & Record<string, unknown>>;
      lastSeq: number;
    };
    const [prompt] = body.prompts;
    if (!prompt) throw new Error("The session has no prompt");
    const events = [
      { type: "session.started", runtime: "claude-code" },
      { type: "prompt.started", promptId: prompt.id },
      ...work(prompt.id),
      ...(running
        ? []
        : [
            { type: "assistant.message", messageId: "answer", text: "The build passes again." },
            { type: "prompt.completed", promptId: prompt.id, usage: { inputTokens: 900, outputTokens: 80 } },
          ]),
    ];
    const start = Date.now() - events.length * 2000;
    const at = (i: number) => new Date(start + i * 2000).toISOString();
    body.events = events.map((event, i) => ({ seq: i + 1, at: at(i), event }));
    body.prompts = [
      {
        ...prompt,
        dispatchedAt: at(1),
        completedAt: running ? null : at(events.length - 1),
        status: running ? "running" : "completed",
      },
    ];
    if (running) body.session = { ...body.session, status: "running" };
    await route.fulfill({ response, json: body });
  });
  await page.route(/\/connector-calls\?/, async (route) => {
    const promptId = new URL(route.request().url()).searchParams.get("promptId");
    const at = new Date().toISOString();
    await route.fulfill({
      json: {
        calls: [
          {
            callId: CALL,
            promptId,
            state: "failed",
            service: "Zendesk",
            action: "create_ticket",
            readOnly: false,
            accountLabel: "support",
            ownAccount: false,
            approvalId: null,
            refusalCode: "unavailable",
            createdAt: at,
            finishedAt: at,
          },
        ],
      },
    });
  });
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  await expect(page.getByTestId("prompt-bubble")).toBeVisible({ timeout: 30_000 });
}

/** Both themes, no sideways scroll and touch targets on what is on screen. */
async function check(page: Page, name: string) {
  const stream = '[data-testid="event-stream"]';
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expectNoSeriousA11y(page, stream);
  }
  await expectNoSidewaysScroll(page, name);
  await captureReview(page, `wz-outcomes-${name}-${test.info().project.name === "mobile" ? "390" : "1440"}`);
}

test("a failure says what is known of it, and thinking has its own rows", async ({ browser }) => {
  test.setTimeout(180_000);
  const opened = await openAs(browser, TESS, test.info().project.name);
  context = opened.context;
  const { page } = opened;
  const stream = page.getByTestId("event-stream");
  const thought = (text: string) => (promptId: string) => ({ type: "assistant.thinking", promptId, text });

  await test.step("a finished turn with a failed command, file tool, unnamed tool and connector", async () => {
    await show(
      page,
      (p) => [
        thought(LONG_THOUGHT)(p),
        ...tool("Read"),
        ...command(0),
        ...command(1),
        ...command(0),
        thought("")(p),
        ...tool("Edit", false),
        ...tool("Tool", false),
        { type: "connector.call", callId: CALL, state: "failed" },
        thought("The edit needs a fresh read first.")(p),
        ...tool("Read"),
        ...tool("Edit"),
      ],
      false,
    );
    await stream.getByTestId("turn-summary").click();
    const groups = stream.getByTestId("tool-group");
    await expect(groups).toHaveCount(2);
    const first = groups.first().getByRole("button").first();
    await expect(first).toHaveAccessibleName(
      "Read 1 file, edited 1 file, ran 3 commands, used 1 other tool · 3 failed",
    );
    // Thinking is never inside the tools.
    await expect(groups.getByTestId("thought-line")).toHaveCount(0);
    await expect(stream.getByTestId("thought-line")).toHaveCount(2);
    await first.click();
    const failed = groups.first().getByTestId("tool-reason");
    await expect(failed).toHaveText([
      "Exit code 1. Its output is not kept in this timeline.",
      "Why this file edit failed is not kept in this timeline.",
      "Which tool it was and why it failed are not kept in this timeline.",
    ]);
    for (const reason of await failed.all()) await expect(reason).toBeVisible();
    await expect(stream.getByTestId("connector-call")).toContainText("Zendesk");
    await expect(stream.getByTestId("connector-ending")).toBeVisible();
    await expectTouchTargets(page, groups.first());
    await check(page, "failures");

    const thinking = stream.getByTestId("thought-line").first();
    await expect(thinking.getByTestId("thought-text")).toHaveCount(0);
    await thinking.getByRole("button").click();
    await expect(thinking.getByTestId("thought-text")).toContainText("The clock is the difference.");
    await check(page, "thought-open");
  });

  await test.step("a long running turn of thoughts and tools stays short", async () => {
    await show(
      page,
      (p) => [
        ...Array.from({ length: 14 }, (_, n) => [
          thought(`Step ${n + 1}: check the next module and compare it with the one before.`)(p),
          ...(n % 3 === 0 ? command(n === 3 ? 1 : 0) : tool("Read")),
        ]).flat(),
        thought("Everything points to the clock.")(p),
      ],
      true,
    );
    const earlier = stream.getByTestId("earlier-steps");
    await expect(earlier).toHaveText(/^Earlier: read \d+ files, ran \d+ commands · 1 failed$/);
    const live = stream.getByTestId("thought-line").last();
    await expect(live).toContainText("Thinking");
    await expect(live).toContainText("Everything points to the clock.");
    await expect(stream.getByText("Thought", { exact: true })).toHaveCount(2);
    await expect(stream.getByTestId("working")).toBeVisible();
    await check(page, "long-turn");
    await earlier.getByRole("button").first().click();
    await expect(earlier.getByTestId("thought-line").first()).toContainText("Step 1:");
  });
});
