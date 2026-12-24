import { AGENT_CHAT_EMOJI, type AgentChatEmojiKey } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AgentEmojiGrid,
  applyEmojiGridKey,
  EMOJI_GRID_COLUMNS,
  emojiGridMove,
  emojiPickerActions,
} from "./agent-emoji-picker";
import { AgentEmojiTile, AgentEmojiTileButton } from "./agent-emoji-tile";

/**
 * 07.23-23 (D-04, UI-SPEC § 6): the owner picks a chat's emoji from the closed 25-emoji grid (07.26 D-52 added inbox
 * last), with the keyboard or a tap.
 * Static markup in node (no DOM): the grid's markup, and the key handling as the pure functions the grid runs.
 */

const KEYS = AGENT_CHAT_EMOJI.map((e) => e.key);
const at = (key: AgentChatEmojiKey) => KEYS.indexOf(key);

/** Runs one key on the grid at `from` and reports what happened. */
function press(key: string, from: AgentChatEmojiKey) {
  const move = vi.fn();
  const pick = vi.fn();
  const close = vi.fn();
  const handled = applyEmojiGridKey(key, at(from), { move, pick, close });
  const moved = move.mock.calls[0]?.[0] as number | undefined;
  return {
    handled,
    movedTo: moved === undefined ? null : KEYS[moved],
    picked: pick.mock.calls[0]?.[0] as AgentChatEmojiKey | undefined,
    closed: close.mock.calls.length,
  };
}

const optionsOf = (html: string) => html.match(/<button\b[^>]*data-testid="agent-emoji-option"[^>]*>/g) ?? [];

describe("the emoji grid (UI-SPEC § 6)", () => {
  it("is one listbox of 25 options, each named by its label, six per row", () => {
    const html = renderToStaticMarkup(<AgentEmojiGrid value="target" onPick={() => {}} />);
    expect(html.match(/role="listbox"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Chat icon"');
    expect(html).toContain("grid-cols-5");
    const options = optionsOf(html);
    expect(options).toHaveLength(25);
    // 07.26 D-52: the import chat's inbox is the last option (the 25th cell ends the fifth row).
    expect(options[24]).toContain('data-key="inbox"');
    expect(html).toContain('data-chat-icon="inbox"');
    expect(EMOJI_GRID_COLUMNS).toBe(5);
    for (const [i, e] of AGENT_CHAT_EMOJI.entries()) {
      expect(options[i]).toContain('role="option"');
      expect(options[i]).toContain(`aria-label="${e.label}"`);
      expect(options[i]).toContain(`data-key="${e.key}"`);
    }
    expect(html).toContain('aria-label="Rocket"');
    expect(html).toContain('data-chat-icon="rocket"');
  });

  it("marks only the current emoji selected, with the bot form's selection look, and is the one tab stop", () => {
    const html = renderToStaticMarkup(<AgentEmojiGrid value="target" onPick={() => {}} />);
    const options = optionsOf(html);
    const selected = options.filter((o) => o.includes('aria-selected="true"'));
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('data-key="target"');
    expect(selected[0]).toContain("bg-brand-soft");
    expect(selected[0]).toContain("ring-primary/40");
    expect(options.filter((o) => o.includes('aria-selected="false"'))).toHaveLength(24);
    // Roving focus: opening focuses the selected option, the only one in the tab order.
    const tabbable = options.filter((o) => o.includes('tabindex="0"'));
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]).toContain('data-key="target"');
  });

  it("options are 40 px on a desktop and 44 px below 1024", () => {
    const options = optionsOf(renderToStaticMarkup(<AgentEmojiGrid value="chat" onPick={() => {}} />));
    for (const o of options) {
      expect(o).toContain("size-10");
      expect(o).toContain("max-lg:size-11");
    }
  });

  it("the sheet grid has the wider gap", () => {
    expect(renderToStaticMarkup(<AgentEmojiGrid value="chat" onPick={() => {}} sheet />)).toContain("gap-2");
    expect(renderToStaticMarkup(<AgentEmojiGrid value="chat" onPick={() => {}} />)).toContain("gap-1");
  });
});

describe("the grid's keys (roving focus)", () => {
  it("ArrowRight moves to the next emoji", () => {
    expect(press("ArrowRight", "target").movedTo).toBe("laptop");
  });

  it("ArrowLeft moves to the previous emoji", () => {
    expect(press("ArrowLeft", "target").movedTo).toBe("alarm");
  });

  it("ArrowDown and ArrowUp move by a row of five", () => {
    expect(press("ArrowDown", "chat").movedTo).toBe("laptop");
    expect(press("ArrowUp", "laptop").movedTo).toBe("chat");
  });

  it("ArrowRight on the last of a row moves to the next row's first, ArrowLeft back", () => {
    expect(press("ArrowRight", "target").movedTo).toBe("laptop");
    expect(press("ArrowLeft", "laptop").movedTo).toBe("target");
  });

  it("Home and End go to the first and the last emoji", () => {
    expect(press("Home", "rocket").movedTo).toBe("chat");
    // 07.26 D-52: inbox is the last emoji.
    expect(press("End", "rocket").movedTo).toBe("inbox");
  });

  it("the edges hold: nothing before the first, after the last, above the first row or below the last", () => {
    expect(emojiGridMove(0, "ArrowLeft")).toBe(0);
    expect(emojiGridMove(24, "ArrowRight")).toBe(24);
    expect(emojiGridMove(3, "ArrowUp")).toBe(3);
    expect(emojiGridMove(20, "ArrowDown")).toBe(20);
    // The final cell is inbox: ArrowDown reaches it from the cell above, and ArrowUp goes back.
    expect(emojiGridMove(19, "ArrowDown")).toBe(24);
    expect(emojiGridMove(24, "ArrowUp")).toBe(19);
  });

  it("Enter and Space pick the focused emoji", () => {
    expect(press("Enter", "laptop")).toMatchObject({ handled: true, picked: "laptop", closed: 0 });
    expect(press(" ", "rocket")).toMatchObject({ handled: true, picked: "rocket" });
  });

  it("Escape closes without a pick", () => {
    expect(press("Escape", "laptop")).toMatchObject({ handled: true, picked: undefined, closed: 1 });
  });

  it("other keys pass through", () => {
    expect(press("a", "laptop")).toMatchObject({
      handled: false,
      movedTo: null,
      picked: undefined,
      closed: 0,
    });
    expect(press("Tab", "laptop").handled).toBe(false);
  });
});

describe("the picker's actions", () => {
  it("a pick closes the picker and saves the new emoji", () => {
    const onPick = vi.fn();
    const onOpenChange = vi.fn();
    const actions = emojiPickerActions({ value: "target", onPick, onOpenChange });
    actions.pick("laptop");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onPick).toHaveBeenCalledExactlyOnceWith("laptop");
  });

  it("picking the current emoji only closes (nothing to save)", () => {
    const onPick = vi.fn();
    const onOpenChange = vi.fn();
    emojiPickerActions({ value: "target", onPick, onOpenChange }).pick("target");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("Escape closes without a call", () => {
    const onPick = vi.fn();
    const onOpenChange = vi.fn();
    emojiPickerActions({ value: "target", onPick, onOpenChange }).close();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("AgentEmojiTile", () => {
  it("renders the glyph of a key at the row size, untinted", () => {
    const html = renderToStaticMarkup(<AgentEmojiTile emoji="calendar" size="row" />);
    expect(html).toContain('data-chat-icon="calendar"');
    expect(html).toContain("size-6");
    expect(html).toContain("text-[15px]");
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("background-color");
  });

  it("renders the header size on the agent's soft colour when tinted", () => {
    const html = renderToStaticMarkup(<AgentEmojiTile emoji="rocket" size="header" color="violet" tinted />);
    expect(html).toContain('data-chat-icon="rocket"');
    expect(html).toContain("size-8");
    expect(html).toContain("text-[18px]");
    expect(html).toContain("var(--agent-violet-soft");
  });

  it("an unknown key shows the chat glyph", () => {
    expect(renderToStaticMarkup(<AgentEmojiTile emoji="nope" size="row" />)).toContain(
      'data-chat-icon="chat"',
    );
  });

  it("the header button is named Change icon, tinted, 44 px below 1024", () => {
    const html = renderToStaticMarkup(
      <AgentEmojiTileButton
        emoji="target"
        color="amber"
        aria-label="Change icon"
        data-testid="agent-chat-emoji"
      />,
    );
    expect(html).toMatch(/^<button\b/);
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Change icon"');
    expect(html).toContain('data-testid="agent-chat-emoji"');
    expect(html).toContain("max-lg:size-11");
    expect(html).toContain("var(--agent-amber-soft");
    expect(html).toContain('data-chat-icon="target"');
  });
});
