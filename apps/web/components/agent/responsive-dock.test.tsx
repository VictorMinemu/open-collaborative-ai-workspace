import { expect, it } from "vitest";
import { dockMode } from "@/lib/right-dock";
import { dockKeyboardAction, dockOverlayActive } from "../shell/dock-overlay";

it("isolates an expanded overlay only while it occludes the current route", () => {
  for (const width of [320, 480, 639, 640, 767, 768, 1023, 1024, 1279, 1280, 1440]) {
    const mode = dockMode(width);
    const full = { mode, hiddenByMain: false, collapsed: false, hasItem: true };
    expect(dockOverlayActive(full)).toBe(width >= 768 && width < 1280);
    for (const off of [{ hiddenByMain: true }, { collapsed: true }, { hasItem: false }]) {
      expect(dockOverlayActive({ ...full, ...off })).toBe(false);
    }
  }
});
it("wraps tab order without consuming a nested popover, sheet or quote dismissal", () => {
  const event = { defaultPrevented: false, inside: true, nested: false, shiftKey: false, key: "Tab" };
  expect(dockKeyboardAction(event, 0, 3)).toBeNull();
  expect(dockKeyboardAction(event, 2, 3)).toBe("first");
  expect(dockKeyboardAction({ ...event, shiftKey: true }, 0, 3)).toBe("last");
  expect(dockKeyboardAction(event, -1, 0)).toBe("root");
  const dismissKey = { ...event, key: "Escape" };
  expect(dockKeyboardAction(dismissKey, 1, 3)).toBe("dismiss");
  for (const blocked of [{ inside: false }, { nested: true }, { defaultPrevented: true }, { key: "Enter" }]) {
    expect(dockKeyboardAction({ ...dismissKey, ...blocked }, 1, 3)).toBeNull();
  }
});
