import type { WorkPrompt, WorkPromptActions, WorkSession } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  canEditPrompt,
  createQueueState,
  makeQueueEditor,
  QueueContext,
  QueuePanel,
  queuedActions,
  queueFeedback,
  queueMove,
  queueNeighbor,
  queueSteer,
  steerQueued,
} from "./queue-panel";
import { QueuedBubbles } from "./queued-bubbles";

vi.mock("@/lib/config", () => ({ useRuntimeConfig: () => ({ apiUrl: "" }) }));
vi.mock("@/lib/workzone-queries", () => ({
  useSteerPrompt: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdatePrompt: () => ({ mutate: vi.fn(), isPending: false }),
}));

const session = { id: "s", status: "running", queueRevision: 17, steerable: true } as WorkSession;
const prompt = (id: string, over: Partial<WorkPrompt> = {}): WorkPrompt =>
  ({
    id,
    body: `Body ${id}`,
    authorName: "Tina",
    authorUserId: "author",
    authorAgent: null,
    attachments: [],
    status: "queued",
    position: 1,
    priority: "normal",
    version: 2,
    dispatchedAt: null,
    steeredInto: null,
    createdAt: "2026-12-04T10:00:00.000Z",
    ...over,
  }) as WorkPrompt;
const none: WorkPromptActions = {
  edit: false,
  cancel: false,
  reorder: false,
  priority: false,
  runNext: false,
  steer: false,
};
const pin = { ...none, runNext: true };

function panel(prompts: WorkPrompt[], rights?: Record<string, WorkPromptActions>, state = session) {
  return renderToStaticMarkup(
    <QueuePanel session={state} prompts={prompts} canPrompt={false} promptActions={rights} />,
  );
}

describe("Queue panel", () => {
  it("offers independent Run next and Unpin controls in the server order without touching the turn", () => {
    const rows = [
      prompt("high", { priority: "high" }),
      prompt("running", { status: "running" }),
      prompt("pinned", { runNext: true, priority: "low" }),
      prompt("joining", { status: "dispatched", steeredInto: "running" }),
      prompt("reader"),
    ];
    const html = panel(rows, { pinned: pin, high: pin, running: pin, joining: pin, reader: none });
    expect(html).toContain("Running now");
    expect(html).toContain("Steering…");
    expect(html).toContain("Runs next");
    expect(html.indexOf("Body pinned")).toBeLessThan(html.indexOf("Body high"));
    expect(html.indexOf("Body high")).toBeLessThan(html.indexOf("Body reader"));
    expect(html.match(/data-testid="queue-run-next"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Unpin prompt 1 by Tina"');
    expect(html).toContain('aria-label="Run next prompt 2 by Tina"');
    expect(html).not.toContain("Move up");
    expect(html).not.toContain('data-testid="steer-prompt"');
  });

  it("keeps a pin visible but read-only without a decision or either displayed version", () => {
    const row = prompt("x", { runNext: true });
    for (const html of [
      panel([row]),
      panel([row], { x: none }),
      panel([{ ...row, version: undefined }], { x: pin }),
      panel([row], { x: pin }, { ...session, queueRevision: undefined }),
    ]) {
      expect(html).toContain("Runs next");
      expect(html).not.toContain('data-testid="queue-run-next"');
    }
  });
});

const control = { ...pin, reorder: true, priority: true, cancel: true, edit: true };
const target = { id: "a", expectedQueueRevision: 17, expectedVersion: 2 };

describe("queue actions shared by one mounted login and session", () => {
  const row = prompt("a");
  const decisions = { a: { ...control, steer: true } };
  it("keeps the opening version, draft and explicit conflict review when the panel remounts", () => {
    const state = createQueueState();
    const update = { mutate: vi.fn() };
    const actions = queuedActions({ update, steer: { mutate: vi.fn() } });
    const panel = (revision = 17) => makeQueueEditor(state, "panel:a", row, revision, decisions, actions);
    panel().onStartEdit();
    panel().onDraft("Keep this text");
    state.reconcile([row], 17, undefined, true);
    expect(panel().draft).toBe("Keep this text");
    expect(makeQueueEditor(state, "timeline:a", row, 17, decisions, actions).editing).toBe(false);
    expect(makeQueueEditor(createQueueState(), "panel:a", row, 17, decisions, actions).editing).toBe(false);
    state.reconcile([row], 18, structuredClone(decisions), false);
    panel(18).onSave(panel(18).draft);
    expect(update.mutate.mock.calls[0]?.[0]).toMatchObject({ ...target, body: "Keep this text" });
    update.mutate.mock.calls[0]?.[1].onError(new ApiRequestError(409, "conflict", "Review this change"));
    expect(panel(18)).toMatchObject({ draft: "Keep this text", conflict: true, canRetry: true });
    panel(18).onSave(panel(18).draft);
    expect(update.mutate).toHaveBeenCalledOnce();
    panel(18).onStartEdit();
    panel(18).onSave(panel(18).draft);
    expect(update.mutate.mock.calls[1]?.[0]).toMatchObject({
      expectedQueueRevision: 18,
      body: "Keep this text",
    });
    update.mutate.mock.calls[1]?.[1].onSuccess();
    expect(panel(18).editing).toBe(false);
    for (const cleanup of [
      () => panel(18).onCancelEdit(),
      () => state.reconcile([], 19, decisions, false),
      () => state.reconcile([row], 18, { a: none }, false),
      () => state.reconcile([row], 18, undefined, false),
    ]) {
      panel(18).onStartEdit();
      panel(18).onDraft("Discard");
      cleanup();
      expect(panel(18)).toMatchObject({ editing: false, draft: "" });
    }
  });

  it("disables competing controls in both queue surfaces until the shared claim clears", () => {
    const state = createQueueState();
    const surfaces = () =>
      renderToStaticMarkup(
        <QueueContext value={state}>
          <QueuePanel
            session={session}
            prompts={[row]}
            canPrompt
            promptActions={structuredClone(decisions)}
          />
          <QueuedBubbles
            session={session}
            prompts={[row]}
            canPrompt
            promptActions={structuredClone(decisions)}
          />
        </QueueContext>,
      );
    expect(state.claim({ ...target, operationId: "steer-a" }, 17, true)).toBe(true);
    const busy = surfaces();
    state.refuse("steer-a");
    const ready = surfaces();
    for (const id of [
      "steer-prompt",
      "timeline-steer",
      "queue-run-next",
      "timeline-edit",
      "timeline-remove",
    ]) {
      const tag = new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`);
      expect(busy.match(tag)?.[0]).toContain('disabled=""');
      expect(ready.match(tag)?.[0]).not.toContain('disabled=""');
    }
  });

  it("issues one steer across panel, timeline and shortcut until refusal or a new revision", async () => {
    const state = createQueueState();
    const held = Promise.withResolvers<void>();
    const send = vi.fn(() => held.promise);
    const surface = (revision = 17) => queueSteer(state, [row], revision, structuredClone(decisions), send);
    const timeline = surface();
    const shortcut = surface();
    steerQueued(surface(), target);
    steerQueued(timeline, target);
    steerQueued(shortcut, target);
    expect(surface().isPending).toBe(true);
    expect(state.claim({ ...target, id: "b", operationId: "different" }, 17)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ ...target, operationId: expect.any(String) }),
    );
    held.reject(new ApiRequestError(409, "not_running", "Refused"));
    await held.promise.catch(() => undefined);
    expect(surface().isPending).toBe(false);
    const accepted = vi.fn().mockResolvedValue(row);
    steerQueued(queueSteer(state, [row], 17, decisions, accepted), target);
    await Promise.resolve();
    expect(surface().isPending).toBe(true);
    expect(accepted).toHaveBeenCalledOnce();
    state.reconcile([row], 18, decisions, false);
    expect(surface(18).isPending).toBe(false);
    expect(createQueueState().pending(17)).toBeUndefined();
  });
});

describe("Versioned queue changes", () => {
  const a = prompt("a");
  const b = prompt("b", { position: 2 });
  const low = prompt("lo", { position: 3, priority: "low" });
  const waiting = [a, b, low];
  const actions = { a: control, b: none, lo: none };

  it("uses the shown waiting index and refuses a stale, missing or unauthorized drag", () => {
    expect(queueMove(waiting, target, b.id, 17, actions)).toEqual({ index: 1 });
    expect(queueMove(waiting, target, low.id, 17, actions)).toMatchObject({
      reason: expect.stringMatching(/priority/),
    });
    for (const move of [
      queueMove(waiting, target, b.id, 18, actions),
      queueMove(waiting, { ...target, expectedVersion: 1 }, b.id, 17, actions),
      queueMove(waiting, target, "gone", 17, actions),
      queueMove(waiting, target, b.id, 17, { a: none }),
      queueMove(waiting.slice(1), target, b.id, 17, actions),
    ])
      expect(move).not.toHaveProperty("index");
  });

  it("lets a person without the right to jump the queue swap only with their own prompts", () => {
    const c = prompt("c", { position: 3 });
    const row = [a, b, c];
    const own = { ...none, cancel: true, edit: true, reorder: true };
    const mine = { a: own, b: none, c: own };
    const from = { id: "a", expectedVersion: 2, expectedQueueRevision: 17 };
    expect(queueNeighbor(row, "a", 1, mine)).toBe("c");
    expect(queueNeighbor(row, "c", -1, mine)).toBe("a");
    expect(queueNeighbor(row, "c", 1, mine)).toBeUndefined();
    expect(queueNeighbor(row, "b", 1, mine)).toBeUndefined();
    expect(queueMove(row, from, "c", 17, mine)).toEqual({ index: 2 });
    expect(queueMove(row, from, "b", 17, mine)).toEqual({ reason: expect.stringMatching(/your own/) });
    // The right over everyone's keeps every place in the band.
    expect(queueNeighbor(row, "a", 1, { ...mine, a: control })).toBe("b");
  });

  it("renders named priorities, keyboard alternatives and a handle only on granted rows", () => {
    const html = panel(waiting, actions);
    expect(html.match(/data-testid="queue-priority"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Priority for prompt 1 by Tina"');
    expect(html).toContain('aria-label="Drag prompt 1 by Tina"');
    expect(html).toContain("Move up");
    expect(html).toContain("Move down");
    expect(html).toContain("Normal priority");
    expect(html).toContain("Low priority");
    expect(html).toContain("within the same priority");
    expect(html.match(/draggable="true"/g)).toHaveLength(1);
    expect(html.match(/role="status"/g)).toHaveLength(1);
  });

  it("honors an edit decision only on a never-dispatched human prompt", () => {
    expect(canEditPrompt(a, control)).toBe(true);
    expect(canEditPrompt(a, none)).toBe(false);
    for (const over of [
      { executionMode: "queue" as const },
      { dispatchedAt: a.createdAt },
      { proposedBy: { agentId: "bot", displayName: "Scout" } },
      { authorAgent: { agentId: "bot", displayName: "Scout", handle: "scout" } },
      { status: "running" as const },
      { steeredInto: "turn" },
    ])
      expect(canEditPrompt({ ...a, ...over }, control)).toBe(false);
  });

  it("announces only confirmed placement and follows the next, previous or heading after removal", () => {
    const moved = { target, before: waiting.map((p) => p.id), remove: false };
    expect(queueFeedback(moved, waiting, 17)).toBeUndefined();
    expect(queueFeedback(moved, [low, b, a], 18)).toEqual({
      focus: a.id,
      message: "Prompt is now #3 in queue.",
    });
    const removed = { ...moved, target: { ...target, id: "b" }, remove: true };
    expect(queueFeedback(removed, [a, low], 18)?.focus).toBe(low.id);
    expect(queueFeedback(removed, [a], 18)?.focus).toBe(a.id);
    expect(queueFeedback(removed, [], 18)).toEqual({ focus: undefined, message: "Prompt removed." });
  });
});

it("reports the confirmed delivery when a steer had to run as a separate turn", () => {
  const standalone = prompt("active", { status: "running", requestedMode: "steer", executionMode: "queue" });
  const html = panel([standalone]);
  expect(html).toContain("Running now");
  expect(html).toContain("Steer ran as a separate turn");
  expect(html).not.toContain("Steer received");
});

it("describes each row's actions and reports the selected priority without listing other active states", () => {
  const html = panel([prompt("a")], { a: control });
  expect(html).toContain("Normal priority");
  expect(html).not.toContain("High priority");
  expect(html).not.toContain("Low priority");
  expect(html).toMatch(/aria-labelledby="[^"]+-edit [^"]+"/);
  expect(html).toMatch(/aria-labelledby="[^"]+-remove [^"]+"/);
});

describe("queue file references", () => {
  const name = "docs/Design 文.md";
  const checkoutGeneration = "5e42940d-48d8-4eb5-8e54-af72b23d8d18";
  const refs = { checkoutGeneration, files: [{ path: name, expiresAt: "2050-01-01T00:00:00.000Z" }] };
  const current = prompt("author", { hostFileRefs: refs, tainted: true });
  it("renders an authorized relative name as inert text without a version, locator or preview", () => {
    const html = panel([current], { author: control });
    expect(html).toContain('data-testid="prompt-file-reference"');
    expect(html).toContain(name);
    expect(html).not.toContain(checkoutGeneration);
    expect(html).not.toContain(refs.files[0]!.expiresAt);
    expect(html).not.toContain('data-testid="prompt-thumb"');
    expect(html).not.toContain('data-testid="prompt-file"');
    expect(html).not.toMatch(/(?:href|src|title)="[^"]*Design/u);
  });
  it("drops absent, expired, invalid and unconfirmed references without disclosing a count", () => {
    for (const html of [
      panel([current]),
      panel([{ ...current, hostFileRefs: undefined }], { author: control }),
      panel([{ ...current, version: undefined }], { author: control }),
      panel([{ ...current, status: "running" }], { author: control }),
      panel(
        [
          {
            ...current,
            hostFileRefs: { ...refs, files: [{ path: name, expiresAt: "2000-01-01T00:00:00.000Z" }] },
          },
        ],
        { author: control },
      ),
      panel(
        [{ ...current, hostFileRefs: { ...refs, files: [{ ...refs.files[0]!, path: "../Design.md" }] } }],
        { author: control },
      ),
    ])
      expect(html).not.toMatch(/prompt-file-reference|Design|Checkout references/u);
  });
});
