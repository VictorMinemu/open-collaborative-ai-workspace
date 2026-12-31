import {
  MESSAGE_SKIPPED_MESSAGE,
  type Permission,
  type WorkPrompt,
  type WorkSession,
  type WorkSessionEventRecord,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildItems } from "./event-stream";
import { queuedPrompts } from "./prompt-state";
import { resumingText, SessionWaiting, TryAgain, waitingText } from "./session-waiting";
import { groupTurns } from "./turn-summary";

const now = new Date(2026, 11, 29, 10, 0);
const P = "018f3c1e-0000-7000-8000-000000000001";

describe("what a paused turn waits for (ADR-0178)", () => {
  it("says what happened and what happens next, never to start the session again", () => {
    const at = new Date(2026, 11, 29, 14, 5).toISOString();
    expect(waitingText({ reason: "usage", until: at, promptId: P }, now)).toMatch(
      /^Usage limit reached\. It continues by itself around .*05/,
    );
    expect(waitingText({ reason: "usage", until: null, promptId: P }, now)).toBe(
      "Usage limit reached. It continues by itself in a moment.",
    );
    expect(waitingText({ reason: "account", until: null, promptId: P }, now)).toContain(
      "once an admin adds or reconnects one",
    );
  });

  it("keeps one turn and one prompt through a pause", () => {
    const usage = { inputTokens: 0, outputTokens: 0 };
    const events = [
      { type: "prompt.started", promptId: P },
      { type: "prompt.completed", promptId: P, usage, isError: true, paused: "usage" },
      { type: "prompt.started", promptId: P, resumed: true },
      { type: "assistant.message", messageId: "m", text: "Done." },
      { type: "prompt.completed", promptId: P, usage },
    ].map((event, i) => ({ seq: i + 1, at: now.toISOString(), event })) as WorkSessionEventRecord[];
    const state = { events, streaming: new Map(), prompts: [], approvals: [] };
    const items = buildItems(state as unknown as Parameters<typeof buildItems>[0]);
    expect(items.filter((i) => i.kind === "prompt")).toHaveLength(1);
    expect(items.flatMap((i) => (i.kind === "system" ? [i.text] : []))).toEqual([
      "Paused: the usage limit was reached. This turn continues by itself.",
      "Continuing where it stopped",
    ]);
    expect(groupTurns(items, [])).toMatchObject([
      { promptId: P, done: true, outcome: { tone: "ok" }, finalMessage: { text: "Done." } },
    ]);
  });

  it("places it ahead of the queue, as the API does", () => {
    const base = { status: "queued", steeredInto: null, createdAt: "", position: 1 };
    const rows = [
      { ...base, id: "high", priority: "high" },
      { ...base, id: "waits", continues: true, position: 9 },
      { ...base, id: "pin", runNext: true, position: 10 },
    ] as unknown as WorkPrompt[];
    expect(queuedPrompts(rows).map((p) => p.id)).toEqual(["pin", "waits", "high"]);
  });
});

describe("a session that comes back after a restart (ADR-0200)", () => {
  type Resuming = NonNullable<WorkSession["resuming"]>;
  const back = (over: Partial<Resuming> = {}): Resuming => ({
    state: "continuing",
    until: null,
    detail: null,
    promptId: P,
    ...over,
  });
  const detail = "The project folder isn’t available on the computer yet.";
  const show = (over: Partial<Parameters<typeof SessionWaiting>[0]["session"]>, viewerCan: Permission[]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SessionWaiting
          session={{
            id: P,
            deviceName: "Studio Mac",
            status: "provisioning",
            waiting: null,
            resuming: null,
            ...over,
          }}
          viewerCan={viewerCan}
        />
      </QueryClientProvider>,
    );

  it("says what happened and what happens next, never a code", () => {
    expect(resumingText(back(), "Studio Mac", now)).toBe("Cut when Studio Mac restarted. Continuing…");
    expect(resumingText(back({ state: "queued" }), "Studio Mac", now)).toBe(
      "Cut when Studio Mac restarted. It continues by itself after the sessions ahead of it.",
    );
    expect(resumingText(back({ state: "queued", promptId: null }), "Studio Mac", now)).toContain(
      "starts again by itself",
    );
    const until = new Date(2026, 11, 29, 10, 5).toISOString();
    expect(resumingText(back({ state: "retrying", detail, until }), "Studio Mac", now)).toMatch(
      /^The project folder isn’t available on the computer yet\. Trying again around .*05/,
    );
    expect(resumingText(back({ state: "retrying", detail }), "Studio Mac", now)).toContain(
      "Trying again in a moment.",
    );
  });

  it("offers to hurry or stop only what waits, to whoever may", () => {
    const both: Permission[] = ["work_session.prompt", "work_session.interrupt"];
    expect(show({}, both)).toBe("");
    const going = show({ resuming: back() }, both);
    expect(going).toContain("Continuing…");
    expect(going).not.toContain("<button");
    const queued = show({ resuming: back({ state: "queued" }) }, both);
    expect(queued).toContain("Continue now");
    expect(queued).toContain("Stop waiting");
    expect(show({ resuming: back({ state: "queued" }) }, [])).not.toContain("<button");
    // Nothing was cut, so there is nothing to stop.
    expect(show({ resuming: back({ state: "queued", promptId: null }) }, both)).not.toContain("Stop waiting");
    expect(show({ resuming: back({ state: "retrying", detail }) }, both)).toContain("Try now");
  });

  it("offers Try again on a session that failed, to whoever may write in it", () => {
    const render = (
      status: WorkSession["status"],
      viewerCan: Permission[],
      lastError: string | null = "Something",
    ) =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <TryAgain session={{ id: P, status, lastError }} viewerCan={viewerCan} />
        </QueryClientProvider>,
      );
    expect(render("failed", ["work_session.prompt"])).toContain("Try again");
    expect(render("failed", ["work_session.read"])).toBe("");
    expect(render("idle", ["work_session.prompt"])).toBe("");
    // Its last message was dropped unread (ADR-0207).
    expect(render("idle", ["work_session.prompt"], MESSAGE_SKIPPED_MESSAGE)).toContain("Try again");
    expect(render("running", ["work_session.prompt"], MESSAGE_SKIPPED_MESSAGE)).toBe("");
  });
});
