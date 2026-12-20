import {
  EventTypes,
  TERMINAL_COMMAND_BYTES,
  type WorkSession,
  type WorkSessionDetail,
  type WorkSessionTerminal,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { type LiveSession, reduceLiveSession } from "@/lib/use-live-session";
import { EventStream } from "./event-stream";
import { PanelTabs, panelTabsOf, restoreSessionPanel, terminalSubscription } from "./session-panels";
import { createTerminalBatch } from "./terminal-output";
import { restoreTerminalScroll, TerminalPanel } from "./terminal-panel";

function panel(state: LiveSession) {
  return renderToStaticMarkup(
    createElement(
      PanelTabs,
      {
        tab: "terminal",
        canReadTerminal: state.canReadTerminal,
        onTab: vi.fn(),
        queued: 0,
        changesCount: 0,
        browser: undefined,
      },
      createElement(TerminalPanel, { state }),
    ),
  );
}

const sessionId = "01a11635-d6e7-7c87-9f17-0000000000c1";
const attemptId = "01a11635-d6e7-7c87-9f17-0000000000a1";
const commandId = "01a11635-d6e7-7c87-9f17-0000000000b1";
const command = { commandId, attemptId, origin: "claude-code" } as const;
const topic = `ws:${sessionId}`;
const detail: WorkSessionDetail = {
  session: {
    id: sessionId,
    runtime: command.origin,
    deviceOnline: true,
    status: "running",
    queueRevision: 1,
  } as WorkSession,
  viewerCan: ["work_session.terminal_view"],
  prompts: [],
  approvals: [],
  events: [],
  lastSeq: 0,
};
function event(seq: number, body: unknown) {
  return {
    kind: "frame",
    frame: {
      op: "ev",
      topic,
      seq,
      type: EventTypes.workSessionEvent,
      data: { at: "2026-12-05T09:00:00.000Z", event: body },
    },
  } as const;
}
const start = event(1, { type: "command.started", ...command, summary: "Run" });
const end = event(2, { type: "command.completed", ...command, exitCode: 0 });
function output(text: string, offset = 0, over: Partial<WorkSessionTerminal> = {}) {
  return {
    kind: "frame",
    frame: {
      op: "eph",
      topic,
      type: "work_session.terminal",
      data: { ...command, sessionId, stream: "stdout", offset, text, truncated: false, ...over },
    },
  } as const;
}
function apply(state: LiveSession | null, ...actions: Parameters<typeof reduceLiveSession>[1][]) {
  return actions.reduce<LiveSession | null>((live, action) => reduceLiveSession(live, action), state)!;
}
const fresh = (read = detail) => apply(null, { kind: "reset", detail: read });

describe("read-only Terminal", () => {
  it("keeps command text inside Terminal even after completion", () => {
    const marker = "Terminal-only content";
    const done = apply(fresh(), start, output(marker), end);
    expect(panel(done)).toContain(marker);
    for (const mode of ["normal", "verbose", "summary"] as const) {
      const stream = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(EventStream, {
            state: done,
            session: detail.session,
            mode,
            onModeChange: vi.fn(),
            activityButton: null,
            history: {
              viewer: null,
              pending: false,
              error: false,
              data: undefined,
              load: vi.fn(),
              close: vi.fn(),
            },
          }),
        ),
      );
      expect(stream).toContain('data-testid="event-stream"');
      expect(stream).not.toContain(marker);
    }
  });
  it("shows the tab only by current grant and never restores a live stream from a preference", () => {
    expect(panelTabsOf(undefined, false, true)).toEqual(["queue", "activity"]);
    const granted = panelTabsOf(undefined, false, true, true);
    expect(granted).toEqual(["queue", "activity", "terminal"]);
    expect(restoreSessionPanel("terminal", granted)).toBeNull();
  });
  it("binds one actual live command through completion without replaying its text", () => {
    const bytes = output("ok🌱");
    const running = apply(fresh(), start, bytes, bytes);
    expect(running.terminal?.stdout).toBe("ok🌱");
    const done = apply(running, end, end, output("late", 6));
    expect(done.terminal).toMatchObject({ ...command, sessionId, stdout: "ok🌱", bytes: 6, complete: true });
    expect(done.lastSeq).toBe(2);
    expect(JSON.stringify(done.events)).not.toContain("ok🌱");
    const replay = { ...detail, events: done.events, lastSeq: 2 };
    expect(apply(fresh(replay), bytes).terminal).toBeUndefined();
    expect(apply(done, { kind: "reset", detail: replay }).terminal).toEqual(done.terminal);
    expect(
      apply(
        done,
        event(3, { type: "command.started", ...command, attemptId: sessionId, summary: "Run" }),
        bytes,
      ).terminal,
    ).toBeUndefined();
  });
  it("renders one labeled selectable text region, with no active controls derived from output", () => {
    // The contract drops path-like tokens, including literal closing tags.
    expect(apply(fresh(), start, output("<em>link</em>")).terminal).toBeUndefined();
    const shown = panel(apply(fresh(), start, output("<em>link<input>\n", 0, { truncated: true }), end));
    expect(shown).toContain("Terminal");
    expect(shown).toContain('aria-label="Command output"');
    expect(shown).toContain('class="select-text');
    expect(shown).toContain("&lt;em&gt;link&lt;input&gt;");
    expect(shown).toContain("Output truncated");
    expect(shown).toContain("Command completed");
    expect(shown).toMatch(/role="region"[^>]+tabindex="0"/iu);
    expect(shown).not.toMatch(/<(a|em|input|textarea|form|iframe)\b|contenteditable|role="log"/iu);
    expect(panel(apply(fresh(), start, output("missing", 10)))).toContain("Some output is missing");
    expect(panel(fresh())).toContain("Waiting for command output");
    const offline = { ...detail, session: { ...detail.session, deviceOnline: false } };
    expect(panel(fresh(offline))).toContain("Device disconnected");
    expect(panel(fresh({ ...detail, viewerCan: [] }))).toBe("");
  });
  it("keeps controls and split link targets inert across stream boundaries, counting original UTF-8 bytes", () => {
    const parts = [
      "start🌱\x1b",
      "]8;;https://example.invalid",
      "\x1b",
      "\\label\x1b]8;;",
      "\x07\x1b[3",
      "1m<em>\u202e\x1b[0m",
    ];
    let current = apply(fresh(), start);
    let offset = 0;
    for (const part of parts) {
      current = apply(current, output(part, offset));
      offset += new TextEncoder().encode(part).length;
    }
    expect(current.terminal?.stdout).toBe("start🌱label<em>");
    expect(current.terminal?.bytes).toBe(offset);
    expect(JSON.stringify(current.terminal)).not.toContain("example.invalid");
  });
  it("accepts only the matching combined stream for Codex and never exposes a split control string", () => {
    const codex = { ...command, origin: "codex" } as const;
    const stream = { origin: "codex", stream: "combined" } as const;
    const initial = fresh({ ...detail, session: { ...detail.session, runtime: "codex" } });
    const first = apply(initial, event(1, { ...codex, type: "command.started", summary: "Sample" }));
    expect(apply(first, output("wrong origin")).terminal).toBeUndefined();
    expect(apply(first, output("wrong stream", 0, { origin: "codex" })).terminal).toBeUndefined();
    const prefix = "é\u009d8;;https://example.invalid";
    const current = apply(
      first,
      output(prefix, 0, stream),
      output("\u009c🌱", new TextEncoder().encode(prefix).length, stream),
    );
    expect(current.terminal?.combined).toBe("é🌱");
    expect(panel(current)).not.toContain("example.invalid");
    expect(
      apply(current, event(2, { ...codex, type: "command.completed", attemptId: sessionId, exitCode: 0 }))
        .terminal,
    ).toBeUndefined();
  });

  it("makes omitted bytes visible without filling gaps or inventing a stream prefix", () => {
    const live = apply(
      fresh(),
      start,
      output("ok"),
      output("missing", 8),
      output("err", 0, { stream: "stderr", truncated: true }),
    );
    expect(live.terminal).toMatchObject({ stdout: "ok", stderr: "err", gap: true, truncated: true });
  });
  it("excludes other sessions, attempts, generic rows and ungranted or invalidated viewers", () => {
    const hidden = output("hidden");
    const denied = fresh({ ...detail, viewerCan: [] });
    expect(apply(denied, start, hidden).terminal).toBeUndefined();
    expect(
      apply(
        fresh(),
        event(1, { type: "tool.started", toolUseId: commandId, name: "shell", summary: "item" }),
        hidden,
      ).terminal,
    ).toBeUndefined();
    const active = apply(fresh(), start);
    for (const wrong of [
      { sessionId: commandId },
      { attemptId: sessionId },
      { commandId: attemptId },
      { origin: "codex", stream: "combined" },
    ] as const)
      expect(apply(active, output("hidden", 0, wrong)).terminal).toBeUndefined();
    const visible = apply(active, hidden);
    expect(visible.terminal?.stdout).toBe("hidden");
    for (const stale of [
      apply(visible, { kind: "disconnect" }),
      apply(visible, { kind: "clear-private" }),
      apply(visible, { kind: "reset", detail: { ...detail, viewerCan: [] } }),
      apply(visible, { kind: "reset", detail: { ...detail, session: { ...detail.session, id: commandId } } }),
    ])
      expect(apply(stale, hidden).terminal).toBeUndefined();
  });
});

function batchFixture() {
  const controller = new AbortController();
  const callbacks = new Map<number, () => void>();
  const listeners = new Set<() => void>();
  let allowed = true;
  let updates = 0;
  let seq = 0;
  let state = apply(fresh(), start);
  const batch = createTerminalBatch({
    id: sessionId,
    signal: controller.signal,
    terminalAccessCurrent: () => allowed,
    watch: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    schedule: (fn) => {
      callbacks.set(++seq, fn);
      return seq;
    },
    cancel: (n) => {
      callbacks.delete(n);
    },
    publish: (frames) => {
      updates++;
      state = apply(state, { kind: "terminal-batch", frames });
    },
    clear: () => {
      state = apply(state, { kind: "close-terminal" });
    },
  });
  return {
    ...batch,
    controller,
    callbacks,
    listeners,
    updates: () => updates,
    state: () => state,
    end: () => {
      batch.flush();
      state = apply(state, end);
    },
    permission: (next: boolean, notify = true) => {
      allowed = next;
      if (notify) for (const fn of listeners) fn();
    },
    paint: () => {
      for (const [id, fn] of callbacks) {
        callbacks.delete(id);
        fn();
      }
    },
  };
}
describe("bounded live output", () => {
  it("keeps one active command across presentations, then drops its output on a real close", () => {
    const b = batchFixture();
    const subscriber = vi.fn(b.open);
    const read = () => ({ ...b.state(), openTerminal: subscriber });
    const owner = terminalSubscription("terminal", true, read());
    const stop = owner?.();
    b.push(output("one ").frame.data);
    b.paint();
    for (const [wide, part, offset] of [
      [false, "two ", 4],
      [true, "three", 8],
    ] as const) {
      expect(terminalSubscription("terminal", true, read())).toBe(owner);
      expect(panel(read())).toContain("one ");
      b.push(output(part, offset).frame.data);
      const view = { scrollHeight: wide ? 220 : 340, scrollTop: 0 };
      restoreTerminalScroll(view, b.state().terminal!, { ...command, top: 45, pinned: false });
      expect(view.scrollTop).toBe(45);
      restoreTerminalScroll(view, b.state().terminal!, {
        ...command,
        attemptId: sessionId,
        top: 45,
        pinned: false,
      });
      expect(view.scrollTop).toBe(view.scrollHeight);
      b.paint();
    }
    expect(subscriber).toHaveBeenCalledOnce();
    expect(b.state().terminal).toMatchObject({ stdout: "one two three", gap: false });
    expect(terminalSubscription("queue", true, read())).toBeUndefined();
    expect(terminalSubscription("terminal", false, read())).toBeUndefined();
    expect(terminalSubscription("terminal", true, { ...read(), rightsPending: true })).toBeUndefined();
    stop?.();
    expect(b.state().terminal).toBeUndefined();
  });

  it("limits the rendered command even when successive batches fit on their own", () => {
    const live = apply(fresh(), start, output("line\n".repeat(500)), output("last\n".repeat(20), 2500));
    expect(live.terminal?.stdout?.split("\n")).toHaveLength(512);
    expect(live.terminal?.truncated).toBe(true);
    expect(panel(live)).toContain("Jump to latest");
  });
  it("coalesces validated UTF-8 fragments and delayed duplicates, then drains the last update once", () => {
    const b = batchFixture();
    const close = b.open();
    const encoded = new TextEncoder().encode("row é🌱\n".repeat(128));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let offset = 0;
    const startTime = performance.now();
    for (let n = 0; n < encoded.length; n += 7) {
      const part = decoder.decode(encoded.subarray(n, n + 7), { stream: true });
      b.push(output(part, offset).frame.data);
      offset += new TextEncoder().encode(part).length;
    }
    expect(decoder.decode()).toBe("");
    b.push(output("row ", 0).frame.data);
    expect(b.callbacks.size).toBe(1);
    expect(b.updates()).toBe(0);
    expect(b.pending()).toMatchObject({ bytes: encoded.length, rows: 129 });
    const pending = b.pending();
    b.paint();
    expect(b.updates()).toBe(1);
    expect(b.state().terminal?.stdout).toEqual("row é🌱\n".repeat(128));
    b.push(output("done", offset).frame.data);
    const late = [...b.callbacks.values()][0]!;
    b.end();
    late();
    expect(b.callbacks.size).toBe(0);
    expect(b.updates()).toBe(2);
    expect(b.state().terminal).toMatchObject({ stdout: `${"row é🌱\n".repeat(128)}done`, complete: true });
    expect(panel(b.state())).toContain("Jump to latest");
    expect(panel(b.state()).match(/role="status"/gu)).toHaveLength(1);
    expect(panel(b.state())).not.toContain('aria-live="polite"');
    close();
    expect(b.state().terminal).toBeUndefined();
    expect(b.pending().bytes).toBe(0);
    expect(b.listeners.size).toBe(0);
    console.info("Synthetic terminal batch", {
      pending,
      updates: b.updates(),
      callbacks: b.callbacks.size,
      elapsedMs: Math.round(performance.now() - startTime),
    });
  });
  it("limits the session to a single bounded command before rendering and trims complete code points across streams", () => {
    const b = batchFixture();
    const close = b.open();
    for (let n = 0; n < 7; n++) b.push(output("a ".repeat(4096), n * 8192).frame.data);
    b.push(output("a ".repeat(4095), 7 * 8192).frame.data);
    b.push(output("A🌱", 0, { stream: "stderr" }).frame.data);
    expect(b.pending().bytes).toBe(TERMINAL_COMMAND_BYTES - 1);
    expect(b.callbacks.size).toBe(1);
    b.paint();
    expect(b.state().terminal).toMatchObject({
      bytes: TERMINAL_COMMAND_BYTES - 1,
      stderr: "A",
      truncated: true,
    });
    expect(b.pending().bytes).toBe(0);
    close();
  });
  it("bounds tiny pending frames even with room in the byte and row budgets", () => {
    const b = batchFixture();
    const close = b.open();
    for (let offset = 0; offset < 512; offset++) b.push(output("x", offset).frame.data);
    expect(b.pending()).toEqual({ rows: 1, bytes: 256, chunks: 256 });
    expect(b.callbacks.size).toBe(1);
    b.paint();
    expect(b.state().terminal).toMatchObject({ bytes: 256, truncated: true });
    close();
  });

  it("enforces the row budget across updates, drops late duplicates, and refuses malformed chunks before scheduling", () => {
    const b = batchFixture();
    const close = b.open();
    b.push(output("\ud800").frame.data);
    b.push(output("other", 0, { sessionId: commandId }).frame.data);
    expect(b.callbacks.size).toBe(0);
    b.push(output("first\n").frame.data);
    b.paint();
    b.push(output("first\n").frame.data);
    b.push(output("n\n".repeat(1000), 6).frame.data);
    expect(b.pending().rows).toBeLessThanOrEqual(512);
    b.paint();
    const terminal = b.state().terminal;
    expect(terminal).toMatchObject({ rows: 512, truncated: true });
    expect(terminal?.stdout?.split("\n")).toHaveLength(512);
    expect(terminal?.stdout?.match(/first/gu)).toHaveLength(1);
    close();
  });
  it.each(["close", "revoked", "aborted", "stale callback"])(
    "retires callbacks and prior output on %s even with a queued paint",
    (reason) => {
      const b = batchFixture();
      b.push(output("no subscriber").frame.data);
      expect(b.callbacks.size).toBe(0);
      const close = b.open();
      b.push(output("early").frame.data);
      b.paint();
      expect(b.state().terminal?.stdout).toEqual("early");
      b.push(output("late", 5).frame.data);
      const callback = [...b.callbacks.values()][0]!;
      if (reason === "close") close();
      if (reason === "aborted") b.controller.abort();
      if (reason === "revoked") b.permission(false);
      if (reason === "stale callback") {
        b.permission(false, false);
        b.paint();
      }
      expect(b.callbacks.size).toBe(0);
      expect(b.pending()).toMatchObject({ bytes: 0, rows: 0 });
      expect(b.listeners.size).toBe(0);
      expect(b.state().terminal).toBeUndefined();
      b.permission(true);
      b.push(output("no restore").frame.data);
      callback();
      expect(b.state().terminal).toBeUndefined();
      expect(b.updates()).toBe(1);
      if (reason !== "aborted") {
        const stop = b.open();
        b.push(output("current").frame.data);
        close();
        callback();
        expect(b.callbacks.size).toBe(1);
        b.paint();
        expect(b.state().terminal?.stdout).toBe("current");
        stop();
      }
    },
  );
});
