import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Composer, slashFieldAria, slashKeyResult } from "./composer";
import { SlashCommandMenu } from "./slash-command-menu";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * 07.26-31 (D-11, D-35, U-13; UI-SPEC § 3, R8): the composer's slash menu in the owner's chats with a personal agent.
 * The web project renders in node without a DOM, so the keys are tested through the pure `slashKeyResult` the composer's
 * `onKeyDown` asks first, and the markup through static rendering.
 */

const key = (k: string, draft: string, active = 0, dismissed = false) =>
  slashKeyResult({ key: k, draft, active, dismissed });

describe("with commands, '/' opens the menu", () => {
  it("arrows move through the rows of '/' with wrapping", () => {
    expect(key("ArrowDown", "/")).toEqual({ handled: true, active: 1 });
    expect(key("ArrowDown", "/", 1)).toEqual({ handled: true, active: 0 });
    expect(key("ArrowUp", "/", 0)).toEqual({ handled: true, active: 1 });
  });

  it("after Escape (dismissed) the keys are the composer's again", () => {
    expect(key("ArrowDown", "/", 0, true)).toEqual({ handled: false });
    expect(key("Enter", "/perfil", 0, true)).toEqual({ handled: false });
  });

  it("a draft with a space, an ordinary message or an empty draft keeps the menu closed: Enter sends normally", () => {
    expect(key("Enter", "/perfil now")).toEqual({ handled: false });
    expect(key("Enter", "hello")).toEqual({ handled: false });
    expect(key("Enter", "")).toEqual({ handled: false });
    expect(key("Enter", "/nothing")).toEqual({ handled: false });
    expect(key("ArrowDown", "/perfil now")).toEqual({ handled: false });
  });

  it("other keys while the menu is open are typing, not the menu's", () => {
    expect(key("a", "/")).toEqual({ handled: false });
    expect(key("Backspace", "/pe")).toEqual({ handled: false });
  });
});

describe("Enter on /perfil sends '/perfil'", () => {
  it("Enter and Tab send the profile command with the word typed", () => {
    expect(key("Enter", "/perfil")).toEqual({ handled: true, send: "/perfil" });
    expect(key("Tab", "/pe")).toEqual({ handled: true, send: "/perfil" });
    expect(key("Enter", "/pr")).toEqual({ handled: true, send: "/profile" });
    expect(key("Enter", "/")).toEqual({ handled: true, send: "/profile" });
  });

  it("an active row past a shorter list runs the first row", () => {
    // '/' listed two rows and the second was active; '/pe' lists one.
    expect(key("Enter", "/pe", 1)).toEqual({ handled: true, send: "/perfil" });
  });
});

describe("Enter on /import navigates to the Import page and sends nothing", () => {
  it("the import command navigates; Escape dismisses and keeps the draft", () => {
    expect(key("Enter", "/import")).toEqual({ handled: true, navigate: "import" });
    expect(key("Enter", "/importar")).toEqual({ handled: true, navigate: "import" });
    expect(key("Enter", "/", 1)).toEqual({ handled: true, navigate: "import" });
    expect(key("Escape", "/import")).toEqual({ handled: true, dismiss: true });
  });
});

describe("the field names the open menu with attributes a textarea supports", () => {
  it("open: aria-controls and the active row's aria-activedescendant, never aria-expanded (invalid on a textbox)", () => {
    expect(slashFieldAria("profile")).toEqual({
      "aria-controls": "slash-menu",
      "aria-activedescendant": "slash-menu-profile",
    });
  });
  it("closed: nothing", () => {
    expect(slashFieldAria(null)).toEqual({});
  });
});

describe("the composer's markup", () => {
  const wrap = (node: ReactNode) =>
    renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
  const composer = (commands?: { onImport: () => void }) =>
    wrap(
      <Composer
        placeholder="Message Nova"
        candidates={[]}
        mentions={false}
        onSend={() => {}}
        {...(commands ? { commands } : {})}
      />,
    );

  it("without commands it renders exactly as before; with commands and an empty draft too", () => {
    const plain = composer();
    expect(plain).toContain('data-testid="composer"');
    expect(plain).not.toContain("aria-controls");
    expect(plain).not.toContain("aria-activedescendant");
    expect(plain).not.toContain("slash-menu");
    expect(composer({ onImport: () => {} })).toBe(plain);
  });

  it("the Commands listbox is the only new listbox and renders nothing without matches", () => {
    expect(
      wrap(<SlashCommandMenu id="slash-menu" matches={[]} active={0} onPick={() => {}} onHover={() => {}} />),
    ).toBe("");
  });
});
