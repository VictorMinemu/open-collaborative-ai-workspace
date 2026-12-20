import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { acceptLiveFrame, livePrivateLink, useLiveStore } from "./live-store";

const store = useLiveStore.getState;
afterEach(() => store().close());
it("requires the live socket epoch, clears private ownership on reconnect and discards late frames", () => {
  const contextId = randomUUID(),
    leaseId = randomUUID(),
    messageId = randomUUID();
  store().open({
    contextId,
    bot: { id: randomUUID(), name: "Scout" },
    signIn: { messageId, host: "signin.ocw.test" },
    takeControl: true,
  });
  store().patch(contextId, {
    conn: "open",
    leaseDeadline: Date.now() + 60000,
    privateId: leaseId,
    server: {
      type: "state",
      state: "controlling",
      pausedFor: "signin",
      activity: null,
      host: "signin.ocw.test",
      secure: true,
      controller: "self",
    },
  });
  expect(livePrivateLink(store().view)).toEqual({ contextId, messageId, leaseId });
  expect(acceptLiveFrame(store().view, contextId, 0)).toBe(true);
  store().patch(contextId, { privateMode: true, hasFrame: true, sensitive: true });
  expect(acceptLiveFrame(store().view, contextId, 0)).toBe(false);
  expect(store().view?.hasFrame).toBe(false);
  store().patch(contextId, { conn: "reconnecting" });
  expect(livePrivateLink(store().view)).toBeNull();
  expect(store().view?.privateId).toBeNull();
  expect(store().view?.sensitive).toBe(false);
  store().patch(contextId, { conn: "open", attempt: 1 });
  expect(acceptLiveFrame(store().view, contextId, 0)).toBe(false);
});
