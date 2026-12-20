import { expect, it, vi } from "vitest";
import { trackDirect } from "./pending-direct";
import { fakePackage, upsert } from "./testing";

it("holds a missing decoded body and stops on timeout without retaining the event", () => {
  vi.useFakeTimers();
  const { ws, peer } = fakePackage();
  const refused = vi.fn();
  const processing = trackDirect(peer, vi.fn(), refused);
  try {
    const key = upsert("BAJA").messages[0]?.key;
    if (!key) throw Error();
    ws.emit("CB:message", { attrs: { id: key.id, from: key.remoteJid, offline: "1" } });
    for (const row of [
      { key },
      { key, message: {} },
      { key, message: { conversation: "x" }, messageStubType: 2 },
    ]) {
      processing.decoded([row]);
      expect(processing.waiting()).toBe(true);
    }
    vi.advanceTimersByTime(60001);
    expect(refused).toHaveBeenCalledOnce();
    expect(refused).toHaveBeenCalledWith();
  } finally {
    processing.close();
    vi.useRealTimers();
  }
  expect(processing.waiting()).toBe(false);
  expect(ws.listenerCount("CB:message")).toBe(0);
});

it("does not upgrade a coalesced offline replay or wait for a group or a self sync", () => {
  const { ws, peer } = fakePackage();
  const refused = vi.fn(),
    revoke = vi.fn();
  const processing = trackDirect(peer, revoke, refused);
  try {
    const { messages } = upsert("ALTA");
    const key = messages[0]?.key;
    if (!key) throw Error();
    for (const from of ["10000:7@s.whatsapp.net", "10000@lid", "10001@g.us"]) {
      ws.emit("CB:message", { attrs: { from, id: key.id } });
    }
    expect(revoke).not.toHaveBeenCalled();
    const attrs = { from: key.remoteJid, id: key.id };
    ws.emit("CB:message", { attrs: { ...attrs, offline: "1" } });
    ws.emit("CB:message", { attrs });
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(processing.decoded(messages)).toBe(true);
    expect(processing.waiting()).toBe(false);
    expect(refused).not.toHaveBeenCalled();
  } finally {
    processing.close();
  }
});
