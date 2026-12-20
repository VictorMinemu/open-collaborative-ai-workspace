import { afterEach, expect, it, vi } from "vitest";
import { cleanPrivateBrowser, installCopyGuard } from "./keys-browser";

afterEach(() => vi.unstubAllGlobals());
it("accepts a clean synthetic browser, rejects local and session storage, cache or database retention and blocks both copy helpers", async () => {
  const marker = "fabricated-private-control";
  const local: Record<string, string> = { theme: "system" },
    session: Record<string, string> = {};
  const cache: string[] = [],
    databases: string[] = [];
  const navigator = { clipboard: { writeText: vi.fn(), write: vi.fn() } };
  const real = navigator.clipboard;
  const listeners = new Map<string, (event: Event) => void>();
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("addEventListener", (name: string, fn: (event: Event) => void) => listeners.set(name, fn));
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("caches", { keys: async () => cache });
  vi.stubGlobal("indexedDB", { databases: async () => databases });
  expect(await cleanPrivateBrowser([marker])).toBe(false);
  installCopyGuard();
  expect(await cleanPrivateBrowser([marker])).toBe(true);
  for (const s of [local, session]) {
    s.draft = JSON.stringify({ nested: marker });
    expect(await cleanPrivateBrowser([marker])).toBe(false);
    delete s.draft;
  }
  for (const entry of [
    "ocw-test-private-upload",
    "fake-kc-token",
    "person@signin.ocw.test",
    "group%40signin.ocw.test",
  ]) {
    local.draft = entry;
    // The complete marker never needs to be sent back to the tab to test for it.
    expect(await cleanPrivateBrowser([])).toBe(false);
    delete local.draft;
  }
  for (const data of [cache, databases]) {
    data.push("private");
    expect(await cleanPrivateBrowser([marker])).toBe(false);
    data.pop();
  }
  expect(await cleanPrivateBrowser([marker])).toBe(true);
  await navigator.clipboard.writeText(marker);
  await navigator.clipboard.write([]);
  expect(real.writeText).not.toHaveBeenCalled();
  expect(real.write).not.toHaveBeenCalled();
  expect(await cleanPrivateBrowser([marker])).toBe(false);
  const event = new Event("copy", { cancelable: true });
  listeners.get("copy")?.(event);
  expect(event.defaultPrevented).toBe(true);
});
