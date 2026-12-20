import { describe, expect, it } from "vitest";
import {
  clampDockWidth,
  DEFAULT_DOCK_PREFS,
  dockAfterThreadPanel,
  dockKeyStep,
  dockMaxWidth,
  dockMode,
  dockShownInMain,
  parseDockItem,
  parseDockPrefs,
} from "./right-dock";

/**
 * 07.23-30 (D-06, UI-SPEC § 7.1-7.5): the right dock's pure rules. What it holds (one typed item), how wide it is
 * (320 … half the viewport, 400 by default), how the separator's keys move it, which layout a width gets, when the main
 * view already shows the same chat, and how a channel thread panel collapses and re-expands it. Persisted prefs are
 * untrusted on read (T-07.23-30-03).
 */

const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";
const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const ITEM = { kind: "agent_chat", conversationId: CHAT, agentId: BOT } as const;
const FILE_ITEM = { kind: "file", root: "sandbox", ref: "reports/q3.md", agentId: BOT } as const;

it("matches the exact shared projection in the main view but never restores it from storage", () => {
  const item = {
    kind: "shared",
    target: { root: "shared", itemId: CHAT, generation: 3, version: 8 },
  } as const;
  expect(dockShownInMain(`/agent/files/shared/${CHAT}/3/8`, item)).toBe(true);
  expect(dockShownInMain(`/agent/files/shared/${CHAT}/4/8`, item)).toBe(false);
  expect(parseDockItem(item)).toBeNull();
});

describe("parseDockPrefs (persisted values are untrusted)", () => {
  it("falls back to the default without a value", () => {
    expect(parseDockPrefs(undefined, 1440)).toEqual({
      item: null,
      width: 400,
      collapsed: false,
      autoCollapsed: false,
    });
    expect(DEFAULT_DOCK_PREFS).toEqual({ item: null, width: 400, collapsed: false, autoCollapsed: false });
  });

  it("keeps a well-formed agent chat item", () => {
    expect(parseDockPrefs({ item: ITEM, width: 480, collapsed: true, autoCollapsed: true }, 1440)).toEqual({
      item: ITEM,
      width: 480,
      collapsed: true,
      autoCollapsed: true,
    });
  });

  it("drops an item of an unknown kind and keeps the rest", () => {
    const prefs = parseDockPrefs({ item: { kind: "file", fileId: CHAT }, width: 500 }, 1440);
    expect(prefs.item).toBeNull();
    expect(prefs.width).toBe(500);
  });

  it("drops an item whose ids are not ids", () => {
    expect(parseDockItem({ kind: "agent_chat", conversationId: "../../etc", agentId: BOT })).toBeNull();
    expect(parseDockItem({ kind: "agent_chat", conversationId: CHAT })).toBeNull();
    expect(parseDockItem("agent_chat")).toBeNull();
    expect(parseDockItem(null)).toBeNull();
  });

  it("only copies the item's known fields", () => {
    expect(parseDockItem({ ...ITEM, url: "https://evil.example" })).toEqual(ITEM);
  });

  it("clamps the width to the viewport on read", () => {
    expect(parseDockPrefs({ width: 9000 }, 1440).width).toBe(720);
    expect(parseDockPrefs({ width: 100 }, 1440).width).toBe(320);
    expect(parseDockPrefs({ width: "wide" }, 1440).width).toBe(400);
    expect(parseDockPrefs({ width: Number.NaN }, 1440).width).toBe(400);
  });

  it("treats a corrupt value as the default", () => {
    expect(parseDockPrefs("garbage", 1440)).toEqual(DEFAULT_DOCK_PREFS);
    expect(parseDockPrefs([1, 2], 1440)).toEqual(DEFAULT_DOCK_PREFS);
    expect(parseDockPrefs({ collapsed: "yes", autoCollapsed: 1 }, 1440)).toEqual(DEFAULT_DOCK_PREFS);
  });

  it("never keeps an automatic collapse without a collapse", () => {
    expect(parseDockPrefs({ item: ITEM, collapsed: false, autoCollapsed: true }, 1440).autoCollapsed).toBe(
      false,
    );
  });
});

/** 07.25-11 Task 3 (D-24, R4; T-0725-11-T): the `file` item, validated on read like the chat item. */
describe("parseDockItem (file)", () => {
  it("keeps a well-formed file item of every root", () => {
    expect(parseDockItem(FILE_ITEM)).toEqual(FILE_ITEM);
    const ID = "01a11635-d6e7-7c87-9f17-0000000000f1";
    const SCOPE = "01a11635-d6e7-7c87-9f17-0000000000a1";
    for (const [root, ref] of [
      ["attachment", ID],
      ["saved", ID],
      ["memory", `${SCOPE}/notes/a.md`],
    ] as const) {
      const item = { kind: "file", root, ref, agentId: BOT } as const;
      expect(parseDockItem(item)).toEqual(item);
    }
    expect(parseDockPrefs({ item: FILE_ITEM, width: 480 }, 1440).item).toEqual(FILE_ITEM);
  });

  it("refuses an unknown root, a foreign agent id and a ref that is not root-relative", () => {
    expect(parseDockItem({ ...FILE_ITEM, root: "secrets" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, root: "uploads" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, agentId: "nova" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, agentId: undefined })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, ref: "../x" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, ref: "/abs" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, ref: "a".repeat(1025) })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, ref: 42 })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, ref: "reports/" })).toBeNull();
    expect(parseDockItem({ ...FILE_ITEM, root: "attachment", ref: "reports/q3.md" })).toBeNull();
  });

  it("rebuilds a file item from its four known fields only", () => {
    expect(parseDockItem({ ...FILE_ITEM, url: "https://evil.example", conversationId: CHAT })).toEqual(
      FILE_ITEM,
    );
  });
});

describe("clampDockWidth", () => {
  it("is 320 … round(0.5 × viewport)", () => {
    expect(dockMaxWidth(1440)).toBe(720);
    expect(dockMaxWidth(1281)).toBe(641);
    expect(clampDockWidth(9000, 1440)).toBe(720);
    expect(clampDockWidth(100, 1440)).toBe(320);
    expect(clampDockWidth(401.6, 1440)).toBe(402);
  });

  it("never goes below the minimum on a narrow viewport", () => {
    expect(dockMaxWidth(500)).toBe(320);
    expect(clampDockWidth(400, 500)).toBe(320);
  });
});

describe("dockKeyStep (the separator's value is the dock's width)", () => {
  it("moving the bar left widens the dock", () => {
    expect(dockKeyStep("ArrowLeft", 400, false, 1440)).toBe(416);
    expect(dockKeyStep("ArrowRight", 400, false, 1440)).toBe(384);
  });

  it("Shift moves by 64", () => {
    expect(dockKeyStep("ArrowLeft", 400, true, 1440)).toBe(464);
    expect(dockKeyStep("ArrowRight", 400, true, 1440)).toBe(336);
  });

  it("Home is the minimum and End the maximum", () => {
    expect(dockKeyStep("Home", 400, false, 1440)).toBe(320);
    expect(dockKeyStep("End", 400, false, 1440)).toBe(720);
  });

  it("stays inside the bounds", () => {
    expect(dockKeyStep("ArrowRight", 330, false, 1440)).toBe(320);
    expect(dockKeyStep("ArrowLeft", 710, true, 1440)).toBe(720);
  });

  it("ignores every other key", () => {
    expect(dockKeyStep("ArrowUp", 400, false, 1440)).toBeNull();
    expect(dockKeyStep("Enter", 400, false, 1440)).toBeNull();
    expect(dockKeyStep("a", 400, false, 1440)).toBeNull();
  });
});

describe("dockMode", () => {
  it("pushes from 1280, overlays from 768, is a sheet below", () => {
    expect(dockMode(1440)).toBe("push");
    expect(dockMode(1280)).toBe("push");
    expect(dockMode(1279)).toBe("overlay");
    expect(dockMode(1024)).toBe("overlay");
    expect(dockMode(768)).toBe("overlay");
    expect(dockMode(767)).toBe("sheet");
    expect(dockMode(390)).toBe("sheet");
  });
});

describe("dockShownInMain (same-chat rule, U-2)", () => {
  it("is true while the Agent section shows the dock's chat", () => {
    expect(dockShownInMain(`/agent/${BOT}/c/${CHAT}`, ITEM)).toBe(true);
    expect(dockShownInMain(`/agent/c/${CHAT}`, ITEM)).toBe(true);
    expect(dockShownInMain(`/agent/${BOT}/c/${CHAT.toUpperCase()}`, ITEM)).toBe(true);
  });

  it("is false anywhere else", () => {
    const other = "01a11635-d6e7-7c87-9f17-0000000000c2";
    expect(dockShownInMain(`/agent/${BOT}/c/${other}`, ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}`, ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/new`, ITEM)).toBe(false);
    expect(dockShownInMain("/chat", ITEM)).toBe(false);
    expect(dockShownInMain(`/chat/dm/${CHAT}`, ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/c/${CHAT}`, null)).toBe(false);
  });
});

describe("dockShownInMain (same-file rule, R4)", () => {
  it("is true while the Files page shows the dock's file", () => {
    expect(dockShownInMain(`/agent/${BOT}/files/sandbox/reports/q3.md`, FILE_ITEM)).toBe(true);
    expect(dockShownInMain(`/agent/${BOT.toUpperCase()}/files/sandbox/reports/q3.md`, FILE_ITEM)).toBe(true);
  });

  it("is false for another path, another bot or another root", () => {
    const otherBot = "01a11635-d6e7-7c87-9f17-0000000000b2";
    expect(dockShownInMain(`/agent/${BOT}/files/sandbox/reports/q4.md`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${otherBot}/files/sandbox/reports/q3.md`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/files/saved/reports/q3.md`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/files/sandbox/reports/`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/files`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/c/${CHAT}`, FILE_ITEM)).toBe(false);
    expect(dockShownInMain(`/agent/${BOT}/files/sandbox/reports/q3.md`, ITEM)).toBe(false);
  });
});

describe("dockAfterThreadPanel (auto-collapse beside a thread, U-3)", () => {
  const open = { item: ITEM, width: 400, collapsed: false, autoCollapsed: false };

  it("collapses an expanded dock when a thread panel opens, as an automatic collapse", () => {
    expect(dockAfterThreadPanel(open, true)).toEqual({ ...open, collapsed: true, autoCollapsed: true });
  });

  it("re-expands when the thread panel closes, only if the collapse was automatic", () => {
    const auto = { ...open, collapsed: true, autoCollapsed: true };
    expect(dockAfterThreadPanel(auto, false)).toEqual(open);
    const manual = { ...open, collapsed: true, autoCollapsed: false };
    expect(dockAfterThreadPanel(manual, false)).toBe(manual);
  });

  it("leaves a manual collapse alone when a thread panel opens", () => {
    const manual = { ...open, collapsed: true, autoCollapsed: false };
    expect(dockAfterThreadPanel(manual, true)).toBe(manual);
  });

  it("changes nothing without an item or while nothing moves", () => {
    const empty = { ...open, item: null };
    expect(dockAfterThreadPanel(empty, true)).toBe(empty);
    expect(dockAfterThreadPanel(open, false)).toBe(open);
  });
});
