import { expect, it, vi } from "vitest";
import { appVisibility, listenForInbox } from "./notification-tap";

function fixture() {
  const events: string[] = [];
  let active = true,
    receive: ((value: unknown) => void) | undefined;
  const last = Promise.withResolvers<boolean>();
  const clear = vi.fn(() => {});
  const gate = {
    pause: () => {
      events.push("hidden");
    },
    wake: async () => {
      events.push("authenticated inbox");
    },
  };
  const stop = listenForInbox(
    {
      pending: () => last.promise,
      clear,
      listen(fn) {
        receive = fn;
        return () => {
          receive = undefined;
        };
      },
    },
    () => active,
    gate,
  );
  const payload = new Proxy(
    {},
    {
      get() {
        throw Error("No notification field should be consumed");
      },
    },
  );
  return {
    events,
    last,
    stop,
    clear,
    lock: () => {
      active = false;
    },
    tap: () => receive?.(payload),
  };
}
it("ignores malicious action and route fields, hides the current page and loads the current inbox only when active", async () => {
  const f = fixture();
  f.tap();
  f.tap();
  expect(f.events).toEqual(["hidden", "authenticated inbox", "hidden", "authenticated inbox"]);
  f.lock();
  f.tap();
  expect(f.events.at(-1)).toBe("hidden");
  f.stop();
  f.tap();
  f.last.resolve(true);
  await Promise.resolve();
  expect(f.events).toHaveLength(5);
  expect(f.clear).toHaveBeenCalledTimes(3);
});
it("handles cold start as a neutral inbox request and never resumes after an account listener is disposed", async () => {
  const f = fixture();
  f.last.resolve(true);
  await Promise.resolve();
  expect(f.events).toEqual(["hidden", "authenticated inbox"]);
  expect(f.clear).toHaveBeenCalledOnce();
  f.stop();
  f.tap();
  expect(f.events).toHaveLength(2);
});

it("treats an Android notification shade as hidden even when the lifecycle remains active", () => {
  let foreground = true;
  const visibility = appVisibility(() => foreground);
  const wake = vi.fn(async () => {}),
    pause = vi.fn();
  let tap = () => {};
  const dispose = listenForInbox(
    {
      pending: async () => false,
      clear: () => {},
      listen(invalidate) {
        tap = invalidate;
        return () => {};
      },
    },
    visibility.active,
    { wake, pause },
  );
  expect(visibility.active()).toBe(true);
  visibility.blur();
  tap();
  expect(pause).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
  foreground = false;
  visibility.focus();
  tap();
  expect(wake).not.toHaveBeenCalled();
  foreground = true;
  tap();
  expect(wake).toHaveBeenCalledOnce();
  dispose();
});
