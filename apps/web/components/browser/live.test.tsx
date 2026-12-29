import type {
  ActivityStep,
  LiveServerFrame,
  LiveStateFrame,
  WorkspaceBridge,
  WorkspaceSocketEvent,
} from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ActivityStepRow, watchable } from "./activity-step";
import { LiveActivityLine } from "./live-activity-line";
import { LiveFrame, placeholderOf } from "./live-frame";
import { LargeHeader, SmallHeader } from "./live-header";
import {
  compositionFrame,
  isAltText,
  isComposingKey,
  isModifierKey,
  type KeyLike,
  keyFrame,
  mouseFrame,
  moveGate,
  pasteFrame,
  SMALL_PAGE,
  toPage,
  wheelFrame,
} from "./live-input";
import { connectLive, installedLiveSocket } from "./live-socket";
import {
  CHIP,
  cornerAfterKey,
  cornerPosition,
  LEASE_MS,
  type LiveUiState,
  type LiveView,
  leaseWarning,
  nearestCorner,
  nextLeaseDeadline,
  refusalSentence,
  timeLeft,
  uiStateOf,
} from "./live-store";
import { TakeoverBar } from "./takeover-bar";

/**
 * The desktop live view (07.8-22; D-07, BRW-02, BRW-03, UI-SPEC §1.1–1.4): the pure input mappers (nothing typed is
 * kept), the state renderer for every row of §1.4 (chip, placeholder, activity line, controls), the lease warning, the
 * corners, the socket's protocol handling and the Watch link. Static markup in node, like the other web tests.
 */

const ID = "0199f1c2-7a4b-7c3d-9e8f-123456789abc";
const BOT = { id: "0199f1c2-7a4b-7c3d-9e8f-000000000001", name: "Scout", avatarUrl: null };

function key(over: Partial<KeyLike> = {}): KeyLike {
  return { key: "a", code: "KeyA", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...over };
}

function state(over: Partial<LiveStateFrame> = {}): LiveStateFrame {
  return {
    type: "state",
    state: "live",
    pausedFor: null,
    activity: null,
    host: "panel.fake.test",
    secure: true,
    controller: null,
    requesterName: "Sam Lee",
    ...over,
  } as LiveStateFrame;
}

function view(over: Partial<LiveView> = {}): LiveView {
  return {
    contextId: ID,
    bot: BOT,
    expanded: false,
    wantControl: false,
    pending: null,
    closeAfterRelease: false,
    conn: "open",
    server: state(),
    viewerCan: { watch: true, control: true },
    leaseDeadline: null,
    sensitive: false,
    hasFrame: true,
    attempt: 0,
    signIn: null,
    closeOnRefuse: false,
    phoneArea: null,
    ...over,
  };
}

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};

function small(v: LiveView) {
  const s = uiStateOf(v);
  return renderToStaticMarkup(
    <div data-testid="live-view" data-state={s}>
      <SmallHeader view={v} state={s} onDragStart={noop} onMoveKey={noop} />
      <LiveFrame view={v} state={s} large={false} />
      <LiveActivityLine view={v} state={s} />
    </div>,
  );
}

function large(v: LiveView) {
  const s = uiStateOf(v);
  return renderToStaticMarkup(
    <div data-testid="live-view" data-state={s}>
      <LargeHeader view={v} state={s} titleId="t" primaryRef={{ current: null }} />
      {s === "controlling" ? <TakeoverBar view={v} frameFocused hintId="h" /> : null}
      <LiveFrame view={{ ...v, expanded: true }} state={s} large hintId="h" />
      <LiveActivityLine view={v} state={s} large />
    </div>,
  );
}

const has = (markup: string, testId: string) => markup.includes(`data-testid="${testId}"`);

describe("live-input: DOM input → LiveInputFrame (never kept)", () => {
  it("keys carry their modifiers; Shift+Esc, the paste chord and composing keys never reach the page", () => {
    expect(keyFrame(key(), "down")).toEqual({
      type: "key",
      event: "down",
      key: "a",
      code: "KeyA",
      modifiers: 0,
    });
    expect(keyFrame(key({ key: "Enter", code: "Enter", shiftKey: true }), "up")).toEqual({
      type: "key",
      event: "up",
      key: "Enter",
      code: "Enter",
      modifiers: 8,
    });
    expect(keyFrame(key({ key: "a", ctrlKey: true, altKey: true, metaKey: true }), "down")).toMatchObject({
      modifiers: 7,
    });
    expect(keyFrame(key({ key: "Tab", code: "Tab" }), "down")).toMatchObject({ key: "Tab" });
    expect(keyFrame(key({ key: "Escape", code: "Escape", shiftKey: true }), "down")).toBeNull();
    expect(keyFrame(key({ key: "Escape", code: "Escape", shiftKey: true }), "up")).toBeNull();
    expect(keyFrame(key({ key: "Escape", code: "Escape" }), "down")).toMatchObject({ key: "Escape" });
    expect(keyFrame(key({ key: "v", code: "KeyV", metaKey: true }), "down")).toBeNull();
    expect(keyFrame(key({ key: "v", code: "KeyV", ctrlKey: true }), "down")).toBeNull();
    expect(keyFrame(key({ key: "Process", code: "KeyA" }), "down")).toBeNull();
    expect(keyFrame(key({ isComposing: true }), "down")).toBeNull();
    expect(keyFrame(key({ code: "" }), "down")).toMatchObject({ code: "Unidentified" });
    expect(keyFrame(key({ key: "x".repeat(33) }), "down")).toBeNull();
    // Only modifiers are remembered to release them when the keyboard leaves the page; never a character.
    expect(["Shift", "Control", "Alt", "Meta"].every(isModifierKey)).toBe(true);
    expect(isModifierKey("a")).toBe(false);
  });

  it("a character written with AltGr or a Mac's Option is text, never a shortcut the page would swallow", () => {
    // Windows with a Spanish keyboard: AltGr+2 may arrive as Ctrl+Alt with key "@".
    const altGr = { ctrlKey: true, altKey: true, getModifierState: () => true };
    for (const char of ["@", "#", "€"]) {
      expect(keyFrame(key({ key: char, code: "Digit2", ...altGr }), "down")).toMatchObject({
        key: char,
        modifiers: 0,
      });
    }
    expect(keyFrame(key({ key: "Ñ", shiftKey: true, ...altGr }), "down")).toMatchObject({ modifiers: 8 });
    // Ctrl+Alt without AltGr stays a shortcut, and so does Alt off a Mac.
    const chord = { ctrlKey: true, altKey: true, getModifierState: () => false };
    expect(keyFrame(key({ key: "a", ...chord }), "down")).toMatchObject({ modifiers: 3 });
    expect(isAltText(key({ key: "@", altKey: true }), true)).toBe(true);
    expect(isAltText(key({ key: "@", altKey: true }), false)).toBe(false);
    expect(isAltText(key({ key: "ArrowLeft", altKey: true }), true)).toBe(false);
  });

  it("a mouse at (160, 100) on a 320×200 frame of a 960×600 page maps to (480, 300); letterbox bars map to nothing", () => {
    const box = { left: 0, top: 0, width: 320, height: 200 };
    expect(toPage(160, 100, box, SMALL_PAGE)).toEqual({ x: 480, y: 300 });
    expect(mouseFrame("down", { clientX: 160, clientY: 100, button: 0 }, box, SMALL_PAGE)).toEqual({
      type: "mouse",
      event: "down",
      x: 480,
      y: 300,
      button: "left",
    });
    expect(mouseFrame("move", { clientX: 10, clientY: 10, button: 2 }, box, SMALL_PAGE)).toMatchObject({
      button: "none",
    });
    expect(mouseFrame("up", { clientX: 10, clientY: 10, button: 2 }, box, SMALL_PAGE)).toMatchObject({
      button: "right",
    });
    // Offset box, scaled: the window's frame sits at (1100, 600).
    expect(
      toPage(1100 + 320, 600 + 200, { left: 1100, top: 600, width: 320, height: 200 }, SMALL_PAGE),
    ).toEqual({
      x: 960,
      y: 600,
    });
    // A box wider than 16:10 is letterboxed left and right (object-contain).
    const wide = { left: 0, top: 0, width: 400, height: 200 };
    expect(toPage(20, 100, wide, SMALL_PAGE)).toBeNull();
    expect(toPage(200, 100, wide, SMALL_PAGE)).toEqual({ x: 480, y: 300 });
  });

  it("paste is cut to 1,000 characters (never half an emoji); composition sends only its final text", () => {
    expect(pasteFrame("x".repeat(1500))).toEqual({ type: "text", text: "x".repeat(1000) });
    const emoji = `${"x".repeat(999)}😀tail`;
    expect(pasteFrame(emoji)).toEqual({ type: "text", text: "x".repeat(999) });
    expect(pasteFrame("")).toBeNull();
    expect(pasteFrame(null)).toBeNull();
    expect(compositionFrame("日本語")).toEqual({ type: "text", text: "日本語" });
    expect(compositionFrame("")).toBeNull();
    expect(isComposingKey({ isComposing: false, key: "a", keyCode: 229 })).toBe(true);
  });

  it("wheel deltas pass through (lines scaled to pixels); mouse moves are gated at 30 Hz", () => {
    const box = { left: 0, top: 0, width: 320, height: 200 };
    expect(
      wheelFrame({ clientX: 160, clientY: 100, deltaX: 0, deltaY: -120, deltaMode: 0 }, box, SMALL_PAGE),
    ).toEqual({
      type: "wheel",
      x: 480,
      y: 300,
      dx: 0,
      dy: -120,
    });
    expect(
      wheelFrame({ clientX: 160, clientY: 100, deltaX: 0, deltaY: 3, deltaMode: 1 }, box, SMALL_PAGE),
    ).toMatchObject({ dy: 48 });
    expect(
      wheelFrame({ clientX: 160, clientY: 100, deltaX: 0, deltaY: 0, deltaMode: 0 }, box, SMALL_PAGE),
    ).toBeNull();
    const gate = moveGate(30);
    expect(gate(0)).toBe(true);
    expect(gate(10)).toBe(false);
    expect(gate(34)).toBe(true);
  });
});

describe("every state of UI-SPEC §1.4: chip, frame area, activity line and controls", () => {
  type Row = {
    name: string;
    v: LiveView;
    state: LiveUiState;
    lines: string[];
    controls: string[];
    absent?: string[];
    image: boolean;
  };
  const rows: Row[] = [
    {
      name: "connecting",
      v: view({ conn: "connecting", server: null, viewerCan: null, hasFrame: false }),
      state: "connecting",
      lines: ["Connecting", "Connecting to Scout's browser…"],
      controls: ["live-expand", "live-close"],
      absent: ["live-take-control"],
      image: false,
    },
    {
      name: "live",
      v: view({ server: state({ activity: "clicking “Orders”" }) }),
      state: "live",
      lines: ["Live", "Scout is clicking “Orders”"],
      controls: ["live-take-control", "live-expand", "live-close"],
      image: true,
    },
    {
      name: "idle",
      v: view({ server: state({ state: "idle" }) }),
      state: "idle",
      lines: ["Idle", "Scout isn't doing anything right now."],
      controls: ["live-take-control", "live-expand", "live-close"],
      image: true,
    },
    {
      name: "paused for an approval",
      v: view({
        server: state({
          state: "paused",
          pausedFor: "approval",
          activity: "clicking “Pay”",
          approvalRoute: `/chat/dm/${ID}?m=${ID}`,
        }),
      }),
      state: "paused",
      lines: ["Paused", "Waiting for approval: clicking “Pay”", "Review"],
      controls: ["live-take-control", "live-expand", "live-close", "live-review"],
      image: true,
    },
    {
      name: "paused for a sign-in, the requester",
      v: view({ server: state({ state: "paused", pausedFor: "signin" }) }),
      state: "paused",
      lines: ["Paused", "Waiting for you to sign in"],
      controls: ["live-take-control", "live-close"],
      image: true,
    },
    {
      name: "paused for a sign-in, someone else",
      v: view({
        server: state({ state: "paused", pausedFor: "signin" }),
        viewerCan: { watch: true, control: false },
      }),
      state: "paused",
      lines: ["Paused", "Waiting for Sam Lee to sign in"],
      controls: ["live-expand", "live-close"],
      absent: ["live-take-control"],
      image: true,
    },
    {
      name: "private, someone else's takeover",
      v: view({
        server: state({
          state: "private",
          privateReason: "takeover",
          controller: "other",
          memberName: "Sam Lee",
          host: null,
          secure: null,
          requesterName: undefined,
        }),
        viewerCan: { watch: true, control: false },
        hasFrame: false,
      }),
      state: "private",
      lines: [
        "Private",
        "Private sign-in in progress",
        "Sam Lee is signing in. The view comes back when they hand control back.",
        "Scout is paused.",
      ],
      controls: ["live-expand", "live-close"],
      absent: ["live-take-control"],
      image: false,
    },
    {
      name: "private, the same person on another device",
      v: view({
        server: state({
          state: "private",
          privateReason: "takeover",
          controller: "other_device",
          host: null,
        }),
        hasFrame: false,
      }),
      state: "private",
      lines: ["Private sign-in in progress", "You're signing in on another device."],
      controls: ["live-expand", "live-close"],
      absent: ["live-take-control"],
      image: false,
    },
    {
      name: "private, a member session (U-2)",
      v: view({
        server: state({
          state: "private",
          privateReason: "member_session",
          memberName: "Sam",
          host: null,
          secure: null,
          requesterName: undefined,
        }),
        viewerCan: { watch: false, control: false },
        hasFrame: false,
      }),
      state: "private",
      lines: ["Private browsing for Sam", "Only Sam can watch while Scout uses their sign-in."],
      controls: ["live-close"],
      absent: ["live-take-control"],
      image: false,
    },
    {
      name: "reconnecting",
      v: view({ conn: "reconnecting" }),
      state: "reconnecting",
      lines: ["Reconnecting", "Connection lost. Reconnecting…"],
      controls: ["live-close"],
      absent: ["live-take-control", "live-expand"],
      image: true,
    },
    {
      name: "error",
      v: view({ conn: "error", server: null, hasFrame: false }),
      state: "error",
      lines: ["Error", "Couldn't connect to the live view.", "Try again"],
      controls: ["live-retry", "live-close"],
      absent: ["live-take-control", "live-expand"],
      image: false,
    },
    {
      name: "no permission",
      v: view({
        conn: "closed",
        server: state({ state: "no_permission", host: null, secure: null, requesterName: undefined }),
        viewerCan: { watch: false, control: false },
        hasFrame: false,
      }),
      state: "no_permission",
      lines: [
        "Unavailable",
        "You can't watch this browser",
        "Only people who can read the conversation where Scout works can watch it.",
      ],
      controls: ["live-close"],
      absent: ["live-take-control", "live-expand"],
      image: false,
    },
  ];
  for (const row of rows) {
    it(`${row.name}: ${row.lines.join(" · ")}`, () => {
      expect(uiStateOf(row.v)).toBe(row.state);
      const markup = small(row.v);
      expect(markup).toContain(`data-state="${row.state}"`);
      const words = text(markup);
      for (const line of row.lines) expect(words).toContain(line);
      expect(words).toContain(CHIP[row.state]);
      for (const id of row.controls) expect(has(markup, id), id).toBe(true);
      for (const id of row.absent ?? []) expect(has(markup, id), id).toBe(false);
      expect(markup.includes("<img"), "frame image").toBe(row.image);
    });
  }

  it("every ended reason has its one sentence; access_lost renders the no-permission placeholder", () => {
    const reasons: Array<[string, string]> = [
      ["closed_by_bot", "Scout closed the browser."],
      ["idle", "The browser closed after 5 minutes without activity."],
      ["kill_switch", "An admin stopped all bot browsers."],
      ["module_off", "Browser was turned off for you."],
      ["crashed", "The browser stopped unexpectedly. Scout can open it again."],
      // ADR-0029: control ended without a hand back after input, so the page was closed instead of handed back.
      [
        "takeover_abandoned",
        "Control ended without a hand back, so the browser closed. Scout can open it again.",
      ],
    ];
    for (const [endReason, sentence] of reasons) {
      const v = view({
        conn: "closed",
        server: state({ state: "ended", endReason: endReason as never }),
        hasFrame: false,
      });
      expect(uiStateOf(v)).toBe("ended");
      const markup = small(v);
      expect(text(markup)).toContain(sentence);
      expect(text(markup)).toContain("Ended");
      expect(has(markup, "live-take-control")).toBe(false);
      expect(has(markup, "live-expand")).toBe(false);
      expect(markup.includes("<img")).toBe(false);
    }
    const lost = view({ conn: "closed", server: state({ state: "ended", endReason: "access_lost" }) });
    expect(uiStateOf(lost)).toBe("no_permission");
    expect(placeholderOf(lost, "no_permission")?.title).toBe("You can't watch this browser");
  });

  it("controlling (large view): In control, the takeover bar, the amber ring and Hand back; no Minimize", () => {
    const v = view({ server: state({ state: "controlling", controller: "self" }), expanded: true });
    const markup = large(v);
    const words = text(markup);
    expect(words).toContain("In control");
    expect(words).toContain("You're in control. Scout is paused.");
    expect(words).toContain("Typing goes to the page · Shift+Esc gives your keyboard back");
    expect(has(markup, "live-hand-back")).toBe(true);
    expect(has(markup, "live-minimize")).toBe(false);
    expect(markup).toContain('role="application"');
    expect(markup).toContain('aria-roledescription="remote browser"');
    expect(markup).toContain('aria-label="panel.fake.test, controlled by you"');
    expect(markup).toContain("ring-amber-500");
    const handingBack = text(large({ ...v, pending: "release" }));
    expect(handingBack).toContain("Handing back…");
  });

  it("watching in the large view: the requester's Take control; others read who can take control", () => {
    const mine = large(view({ expanded: true }));
    expect(has(mine, "live-take-control")).toBe(true);
    expect(text(mine)).toContain("Take control");
    expect(has(mine, "live-minimize")).toBe(true);
    expect(mine).not.toContain('role="application"');
    const taking = text(large(view({ expanded: true, pending: "take" })));
    expect(taking).toContain("Taking control…");
    const theirs = large(view({ expanded: true, viewerCan: { watch: true, control: false } }));
    expect(has(theirs, "live-take-control")).toBe(false);
    expect(text(theirs)).toContain("Only Sam Lee can take control here.");
  });

  it("refusals read the fixed sentences", () => {
    const v = view();
    expect(refusalSentence("someone_else", v)).toBe("Someone else is in control right now.");
    expect(refusalSentence("not_allowed", v)).toBe("Only Sam Lee can take control here.");
    expect(refusalSentence("expired", v)).toBe("This sign-in expired. Ask Scout again.");
  });
});

describe("the idle lease (UI-SPEC §1.3)", () => {
  it("a changed expiresAt renews the deadline 10 minutes from now; the same one (the 9-minute warning) keeps it", () => {
    const first = nextLeaseDeadline({ expiresAt: null, deadline: null }, "2026-10-21T10:10:00.000Z", 1_000);
    expect(first).toBe(1_000 + LEASE_MS);
    expect(
      nextLeaseDeadline(
        { expiresAt: "2026-10-21T10:10:00.000Z", deadline: first },
        "2026-10-21T10:10:00.000Z",
        9e5,
      ),
    ).toBe(first);
    expect(
      nextLeaseDeadline(
        { expiresAt: "2026-10-21T10:10:00.000Z", deadline: first },
        "2026-10-21T10:11:00.000Z",
        60_000,
      ),
    ).toBe(60_000 + LEASE_MS);
  });

  it("the warning shows in the last five minutes with Keep control", () => {
    expect(leaseWarning(null, 0)).toBeNull();
    expect(leaseWarning(LEASE_MS, 0)).toBeNull();
    expect(leaseWarning(LEASE_MS, 54 * 60_000)).toBeNull();
    expect(leaseWarning(LEASE_MS, 55 * 60_000 + 1_000)).toBe(299);
    expect([299, 60, 59].map(timeLeft)).toEqual(["4:59 min", "1:00 min", "59 s"]);
    const v = view({
      server: state({ state: "controlling", controller: "self" }),
      leaseDeadline: Date.now() + 30_000,
    });
    const markup = renderToStaticMarkup(<TakeoverBar view={v} frameFocused={false} hintId="h" />);
    expect(text(markup)).toMatch(/Still there\? Control goes back to Scout in (29|30) s\./);
    expect(has(markup, "live-keep-control")).toBe(true);
    const calm = renderToStaticMarkup(
      <TakeoverBar view={{ ...v, leaseDeadline: Date.now() + LEASE_MS }} frameFocused={false} hintId="h" />,
    );
    expect(text(calm)).toContain("Click the page to type");
  });
});

describe("the takeover bar keeps its height when the page gains or loses focus", () => {
  // 07.13 D-31 (desktop): a click on a hand back button blurs the focused page. If the keyboard hint changed lines then
  // (2 lines in the 380 px Browser panel, 1 once blurred), everything under the bar moved before mouseup and the click
  // was lost. Both hints share one cell; only which one shows changes, so the bar's height never depends on focus.
  const v = view({ server: state({ state: "controlling", controller: "self" }) });
  const bar = (frameFocused: boolean) =>
    renderToStaticMarkup(<TakeoverBar view={v} frameFocused={frameFocused} hintId="hint" />);
  const TYPING = "Typing goes to the page · Shift+Esc gives your keyboard back";
  const CLICK = "Click the page to type";
  const spanOf = (markup: string, words: string) =>
    markup.match(new RegExp(`<span[^>]*>${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</span>`))?.[0] ?? "";

  it("both hints are always laid out, in one grid cell", () => {
    for (const focused of [true, false]) {
      const html = bar(focused);
      expect(text(html)).toContain(TYPING);
      expect(text(html)).toContain(CLICK);
      for (const words of [TYPING, CLICK]) expect(spanOf(html, words)).toMatch(/col-start-1 row-start-1/);
    }
  });

  it("the one that applies is shown and describes the page; the other is invisible and hidden from assistive tech", () => {
    for (const [focused, shown, other] of [
      [true, TYPING, CLICK],
      [false, CLICK, TYPING],
    ] as const) {
      const html = bar(focused);
      expect(spanOf(html, shown)).toContain('id="hint"');
      expect(spanOf(html, shown)).not.toMatch(/invisible|aria-hidden/);
      expect(spanOf(html, other)).toMatch(/\binvisible\b/);
      expect(spanOf(html, other)).toContain('aria-hidden="true"');
      expect(spanOf(html, other)).not.toContain('id="hint"');
    }
  });

  it("on a phone the bar has no keyboard hint at all", () => {
    const html = renderToStaticMarkup(<TakeoverBar view={v} frameFocused={false} hintId="hint" phone />);
    expect(text(html)).not.toContain(CLICK);
    expect(text(html)).not.toContain(TYPING);
  });
});

describe("the small window's corners (UI-SPEC §1.1)", () => {
  const vp = { width: 1440, height: 900, rail: 240 };
  it("bottom-right by default is 16 from the right and 96 from the bottom; the left inset clears the rail", () => {
    expect(cornerPosition("bottom-right", vp)).toEqual({ left: 1440 - 16 - 320, top: 900 - 96 - 272 });
    expect(cornerPosition("top-left", vp)).toEqual({ left: 256, top: 72 });
  });
  it("a drop snaps to the nearest corner; arrows move to the adjacent one", () => {
    expect(nearestCorner(300, 500, vp)).toBe("bottom-left");
    expect(nearestCorner(1000, 80, vp)).toBe("top-right");
    expect(cornerAfterKey("bottom-right", "ArrowLeft")).toBe("bottom-left");
    expect(cornerAfterKey("bottom-left", "ArrowUp")).toBe("top-left");
    expect(cornerAfterKey("bottom-left", "ArrowLeft")).toBeNull();
    expect(cornerAfterKey("bottom-left", "Enter")).toBeNull();
  });
});

describe("Watch on a browser step (Surface 1b)", () => {
  const step: ActivityStep = {
    id: "s1",
    tool: "ocw_browser_open",
    verb: "opened",
    target: "panel.fake.test",
    outcome: { kind: "ok", code: null, exitCode: null, durationMs: 300 },
    signedIn: false,
    contextId: ID,
    contextOpen: true,
    approvalMessageRoute: null,
    details: null,
  };
  it("only a browser step whose page is open, with the bot known", () => {
    expect(watchable(step, BOT)).toBe(true);
    expect(watchable({ ...step, contextOpen: false }, BOT)).toBe(false);
    expect(watchable({ ...step, contextOpen: undefined }, BOT)).toBe(false);
    expect(watchable(step, undefined)).toBe(false);
    expect(watchable({ ...step, tool: "ocw_sandbox_write" }, BOT)).toBe(false);
    const viewer = { meId: null, requester: null };
    expect(
      has(renderToStaticMarkup(<ActivityStepRow step={step} viewer={viewer} bot={BOT} />), "activity-watch"),
    ).toBe(true);
    expect(
      has(
        renderToStaticMarkup(
          <ActivityStepRow step={{ ...step, contextOpen: false }} viewer={viewer} bot={BOT} />,
        ),
        "activity-watch",
      ),
    ).toBe(false);
  });
});

describe("the live-view socket (P-08)", () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    binaryType = "";
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    sent: string[] = [];
    constructor(
      readonly url: string,
      readonly protocols: string[],
    ) {
      FakeSocket.all.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    closedWith: number | undefined;
    close(code?: number) {
      this.closedWith = code;
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("authenticates with the subprotocol, parses control frames, hands binary frames on, and stops after no_permission", async () => {
    FakeSocket.all = [];
    const servers: unknown[] = [];
    const frames: Blob[] = [];
    const statuses: string[] = [];
    connectLive(
      ID,
      { onServer: (f) => servers.push(f), onFrame: (b) => frames.push(b), onStatus: (s) => statuses.push(s) },
      {
        url: "ws://api.test/api/v1/live/browser/x",
        getToken: async () => "jwt",
        WebSocketCtor: FakeSocket as never,
      },
    );
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    expect(ws.protocols).toEqual(["ocw.v1", "ocw.auth.jwt"]);
    expect(ws.url).not.toContain("jwt");
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ type: "viewerCan", watch: false, control: false }) });
    ws.onmessage?.({ data: '{"type":"eval"}' });
    ws.onmessage?.({ data: "not json" });
    ws.onmessage?.({ data: new Blob([new Uint8Array([0xff, 0xd8, 0xff])]) });
    ws.onmessage?.({
      data: JSON.stringify(state({ state: "no_permission", host: null, requesterName: undefined })),
    });
    ws.onclose?.({ code: 4403 });
    await flush();
    expect(servers).toHaveLength(2);
    expect(frames).toHaveLength(1);
    expect(statuses).toEqual(["connecting", "open", "closed"]);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("four silent checks close a socket the browser never reported dead, and it reconnects", async () => {
    vi.useFakeTimers();
    try {
      FakeSocket.all = [];
      const statuses: string[] = [];
      connectLive(
        ID,
        { onServer: noop, onFrame: noop, onStatus: (s) => statuses.push(s) },
        {
          url: "ws://api.test/x",
          getToken: async () => "jwt",
          WebSocketCtor: FakeSocket as never,
          random: () => 0,
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      (FakeSocket.all[0] as FakeSocket).open();
      // The heartbeat arrives: no reconnect.
      for (let i = 0; i < 6; i++) {
        (FakeSocket.all[0] as FakeSocket).onmessage?.({ data: JSON.stringify(state()) });
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(FakeSocket.all).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(statuses).toContain("reconnecting");
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeSocket.all).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send() writes JSON only while open", async () => {
    FakeSocket.all = [];
    const conn = connectLive(
      ID,
      { onServer: noop, onFrame: noop, onStatus: noop },
      { url: "ws://api.test/x", getToken: async () => "jwt", WebSocketCtor: FakeSocket as never },
    );
    expect(conn.send({ type: "take" })).toBe(false);
    await flush();
    (FakeSocket.all[0] as FakeSocket).open();
    expect(conn.send({ type: "take" })).toBe(true);
    expect((FakeSocket.all[0] as FakeSocket).sent).toEqual(['{"type":"take","resume":null}']);
    conn.close();
  });

  // ---- ADR-0153: control survives a dropped connection
  const LEASE_ID = "7b3a1f8e-2c55-4c1a-9a0e-6a6f0c0f7d11";
  const LEASE = { type: "lease", expiresAt: "2026-10-21T10:10:00.000Z" };
  const mine = () => state({ state: "controlling", controller: "self" });
  const parsed = (s: FakeSocket) => s.sent.map((d) => JSON.parse(d) as Record<string, unknown>);
  async function controlled() {
    FakeSocket.all = [];
    const servers: LiveServerFrame[] = [];
    const statuses: string[] = [];
    const frames: Blob[] = [];
    let lost = 0;
    const conn = connectLive(
      ID,
      {
        onServer: (f) => servers.push(f),
        onFrame: (b) => frames.push(b),
        onStatus: (s) => statuses.push(s),
        onControlLost: () => lost++,
      },
      {
        url: "ws://api.test/x",
        getToken: async () => "jwt",
        WebSocketCtor: FakeSocket as never,
        random: () => 0,
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.all[0] as FakeSocket;
    const say = (s: FakeSocket, f: unknown) => s.onmessage?.({ data: JSON.stringify(f) });
    first.open();
    say(first, state());
    conn.send({ type: "take" });
    say(first, { ...LEASE, resume: LEASE_ID });
    say(first, mine());
    const drop = async (s: FakeSocket) => {
      s.readyState = 3;
      s.onclose?.({ code: 1006 });
      await vi.advanceTimersByTimeAsync(5);
      const next = FakeSocket.all.at(-1) as FakeSocket;
      expect(next).not.toBe(s);
      next.open();
      return next;
    };
    return { conn, servers, statuses, frames, first, say, drop, lost: () => lost };
  }
  const timed = (name: string, run: () => Promise<void>) =>
    it(name, async () => {
      vi.useFakeTimers();
      try {
        await run();
      } finally {
        vi.useRealTimers();
      }
    });

  timed("a drop in control comes back with the key first; nothing shows someone else meanwhile", async () => {
    const t = await controlled();
    const next = await t.drop(t.first);
    expect(parsed(next)).toEqual([{ type: "take", resume: LEASE_ID }]);
    expect(t.statuses.at(-1)).toBe("reconnecting");
    const before = t.servers.length;
    t.say(
      next,
      state({ state: "private", privateReason: "takeover", controller: "other_device", host: null }),
    );
    expect(t.servers).toHaveLength(before);
    // Input typed before the answer goes nowhere: it would be out of order, or on a page that is not theirs.
    expect(t.conn.send({ type: "text", text: "x" })).toBe(false);
    t.say(next, { ...LEASE, resume: LEASE_ID });
    t.say(next, mine());
    expect(t.statuses.at(-1)).toBe("open");
    expect(t.servers.at(-1)).toMatchObject({ state: "controlling" });
    expect(t.conn.send({ type: "text", text: "x" })).toBe(true);
    // And a second drop works the same.
    const third = await t.drop(next);
    expect(parsed(third)).toEqual([{ type: "take", resume: LEASE_ID }]);
    expect(t.lost()).toBe(0);
    t.conn.close();
  });

  timed("a state that came before the answer is shown with it", async () => {
    const t = await controlled();
    const next = await t.drop(t.first);
    const before = t.servers.length;
    t.say(next, mine());
    expect(t.servers).toHaveLength(before);
    t.say(next, { ...LEASE, resume: LEASE_ID });
    expect(t.servers.slice(before).map((f) => f.type)).toEqual(["state", "lease"]);
    t.conn.close();
  });

  timed(
    "control that ended meanwhile leaves the person watching and says so once; the key is forgotten",
    async () => {
      const t = await controlled();
      const next = await t.drop(t.first);
      t.say(next, state());
      t.say(next, { type: "refused", op: "take", reason: "expired" });
      expect(t.lost()).toBe(1);
      expect(t.statuses.at(-1)).toBe("open");
      expect(t.servers.at(-1)).toMatchObject({ type: "state", state: "live" });
      const third = await t.drop(next);
      expect(parsed(third)).toEqual([]);
      t.conn.close();
    },
  );

  timed("a hand back cut by the drop is said again; after a confirmed one the key is gone", async () => {
    const t = await controlled();
    t.conn.send({ type: "release" });
    const next = await t.drop(t.first);
    t.say(next, { ...LEASE, resume: LEASE_ID });
    expect(parsed(next)).toEqual([{ type: "take", resume: LEASE_ID }, { type: "release" }]);
    t.say(next, mine());
    t.say(next, state());
    const third = await t.drop(next);
    expect(parsed(third)).toEqual([]);
    t.conn.close();
  });

  timed("every frame is confirmed, so the server never queues old ones", async () => {
    const t = await controlled();
    t.first.sent.length = 0;
    t.first.onmessage?.({ data: new Blob([new Uint8Array([0xff])]) });
    expect(parsed(t.first)).toEqual([{ type: "ack" }]);
    expect(t.frames).toHaveLength(1);
    t.conn.close();
  });

  timed("a socket given up for silence says it was lost; closing the view does not", async () => {
    const t = await controlled();
    await vi.advanceTimersByTimeAsync(25_010);
    expect(t.first.closedWith).toBe(4000);
    const next = FakeSocket.all.at(-1) as FakeSocket;
    next.open();
    t.conn.close();
    expect(next.closedWith).toBe(1000);
  });
});

describe("the live view in the installed app (ADR-0153)", () => {
  const TARGET = { kind: "work_browser" as const, id: ID };
  function bridge(ok = true) {
    let emit: (event: WorkspaceSocketEvent) => void = noop;
    const commands: Record<string, unknown>[] = [];
    const released = vi.fn();
    return {
      commands,
      released,
      say: (event: Record<string, unknown>) => emit({ id: commands[0]?.id, ...event } as never),
      emit: (event: WorkspaceSocketEvent) => emit(event),
      it: {
        viewer: "viewer-proof",
        socket: vi.fn(async (command: Record<string, unknown>) => {
          commands.push(command);
          return ok;
        }),
        subscribe: (listener: typeof emit) => {
          emit = listener;
          return released;
        },
      } as unknown as WorkspaceBridge,
    };
  }
  const socketOf = (b: ReturnType<typeof bridge>) => {
    const Ctor = installedLiveSocket(b.it, TARGET);
    const seen = { open: 0, data: [] as unknown[], closed: [] as number[] };
    const s = new Ctor("ignored", ["ignored"]);
    s.onopen = () => seen.open++;
    s.onmessage = (ev) => seen.data.push(ev.data);
    s.onclose = (ev) => seen.closed.push(ev.code);
    return { s, seen };
  };

  it("asks the main process for the view by id; no address, no token", async () => {
    const b = bridge();
    const { s, seen } = socketOf(b);
    expect(b.commands).toEqual([
      { id: expect.any(String), op: "open", viewer: "viewer-proof", live: TARGET },
    ]);
    s.send("early");
    b.say({ op: "open" });
    b.say({ op: "message", data: "{}" });
    b.say({ op: "frame", data: new Uint8Array([0xff, 0xd8]) });
    b.emit({ id: "7b3a1f8e-2c55-4c1a-9a0e-6a6f0c0f7d11", op: "message", data: "another socket" });
    expect(seen.open).toBe(1);
    expect(seen.data[0]).toBe("{}");
    expect(seen.data).toHaveLength(2);
    expect((seen.data[1] as Blob).type).toBe("image/jpeg");
    expect((seen.data[1] as Blob).size).toBe(2);
    s.send("later");
    expect(b.commands.slice(1)).toEqual([{ id: b.commands[0]?.id, op: "send", data: "later" }]);
  });

  it("keeps the server's final codes, a drop, and says when the page gave a silent socket up", async () => {
    for (const [event, code] of [
      [{ op: "ended", code: 4403 }, 4403],
      [{ op: "close", code: 1006 }, 1006],
    ] as const) {
      const b = bridge();
      const { seen } = socketOf(b);
      b.say(event);
      b.say(event);
      expect(seen.closed).toEqual([code]);
      expect(b.released).toHaveBeenCalledTimes(1);
    }
    const lost = bridge();
    socketOf(lost).s.close(4000);
    expect(lost.commands.at(-1)).toMatchObject({ op: "close", lost: true });
    const left = bridge();
    socketOf(left).s.close(1000);
    expect(left.commands.at(-1)).not.toHaveProperty("lost");
    const refused = bridge(false);
    const { seen } = socketOf(refused);
    await Promise.resolve();
    await Promise.resolve();
    expect(seen.closed).toEqual([4401]);
  });
});
