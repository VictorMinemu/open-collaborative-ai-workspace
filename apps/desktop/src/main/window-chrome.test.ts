import { INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { ShowAppMenuArgs, TitleBarThemeArgs } from "../shared/ipc";
import { drawsTitleBar, isMainChromeSender, mainWindowChrome, TITLE_BAR_HEIGHT } from "./window-chrome";

describe("main window chrome", () => {
  it("draws its own title bar on Windows and Linux only", () => {
    expect(drawsTitleBar("win32")).toBe(true);
    expect(drawsTitleBar("linux")).toBe(true);
    expect(drawsTitleBar("darwin")).toBe(false);
    expect(mainWindowChrome("darwin", "dark")).toEqual({});
    expect(mainWindowChrome("win32", "dark")).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#070709", symbolColor: "#c4c4cc", height: TITLE_BAR_HEIGHT },
    });
    expect(mainWindowChrome("linux", "light").titleBarOverlay).toMatchObject({ color: "#f9f9fa" });
  });

  it("accepts only the installed document in the main window's main frame", () => {
    const sender = {};
    const frame = { url: `${INSTALLED_WORKSPACE_ORIGIN}/login`, parent: null };
    expect(isMainChromeSender({ sender, senderFrame: frame }, sender)).toBe(true);
    expect(isMainChromeSender({ sender: {}, senderFrame: frame }, sender)).toBe(false);
    expect(isMainChromeSender({ sender, senderFrame: frame }, null)).toBe(false);
    expect(isMainChromeSender({ sender, senderFrame: { ...frame, parent: {} } }, sender)).toBe(false);
    expect(isMainChromeSender({ sender, senderFrame: { ...frame, detached: true } }, sender)).toBe(false);
    expect(isMainChromeSender({ sender, senderFrame: { ...frame, url: "https://evil.test/" } }, sender)).toBe(
      false,
    );
    expect(isMainChromeSender({ sender, senderFrame: null }, sender)).toBe(false);
  });

  it("validates the menu position and the theme", () => {
    expect(ShowAppMenuArgs.parse({ x: 8, y: 32 })).toEqual({ x: 8, y: 32 });
    expect(() => ShowAppMenuArgs.parse({ x: -1, y: 0 })).toThrow();
    expect(() => ShowAppMenuArgs.parse({ x: 1.5, y: 0 })).toThrow();
    expect(() => ShowAppMenuArgs.parse({ x: 1, y: 1, extra: true })).toThrow();
    expect(TitleBarThemeArgs.parse("dark")).toBe("dark");
    expect(() => TitleBarThemeArgs.parse("blue")).toThrow();
  });
});
