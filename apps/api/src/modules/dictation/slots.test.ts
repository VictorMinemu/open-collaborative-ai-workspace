import { describe, expect, it } from "vitest";
import { createDictationSlots, type SlotRedis } from "./slots";

/** Review WR-01, WR-02: one dictation in flight per member (across instances), a bounded number per instance. */

/** An in-memory stand-in for the two Redis commands the slots use (`SET NX PX` and the compare-and-delete). */
function fakeRedis(opts: { down?: boolean } = {}) {
  const store = new Map<string, string>();
  const redis: SlotRedis = {
    async set(key, value, o) {
      if (opts.down) throw new Error("redis down");
      expect(o).toMatchObject({ condition: "NX", expiration: { type: "PX" } });
      if (store.has(key)) return null;
      store.set(key, value);
      return "OK";
    },
    async eval(_script, o) {
      if (opts.down) throw new Error("redis down");
      const [key] = o.keys;
      const [token] = o.arguments;
      if (key !== undefined && store.get(key) === token) {
        store.delete(key);
        return 1;
      }
      return 0;
    },
  };
  return { redis, store };
}

describe("createDictationSlots", () => {
  it("one slot per member: a second dictation of the same member is refused until the first releases", async () => {
    const { redis, store } = fakeRedis();
    const slots = createDictationSlots({ redis, maxConcurrent: 8 });
    const first = await slots.acquire("u1");
    expect(typeof first).toBe("object");
    expect(await slots.acquire("u1")).toBe("member_busy");
    // Another member is not blocked.
    const other = await slots.acquire("u2");
    expect(typeof other).toBe("object");
    expect(slots.inFlight()).toBe(2);
    if (typeof first === "object") await first.release();
    expect([...store.keys()]).toEqual(["ocw:dictation:inflight:u2"]);
    const again = await slots.acquire("u1");
    expect(typeof again).toBe("object");
  });

  it("at most maxConcurrent per instance: the next is refused at once, and a refusal holds nothing", async () => {
    const { redis, store } = fakeRedis();
    const slots = createDictationSlots({ redis, maxConcurrent: 2 });
    const a = await slots.acquire("a");
    await slots.acquire("b");
    expect(await slots.acquire("c")).toBe("server_busy");
    expect(store.has("ocw:dictation:inflight:c")).toBe(false);
    expect(slots.inFlight()).toBe(2);
    if (typeof a === "object") await a.release();
    expect(slots.inFlight()).toBe(1);
    expect(typeof (await slots.acquire("c"))).toBe("object");
  });

  it("a member refusal gives the instance slot back", async () => {
    const { redis } = fakeRedis();
    const slots = createDictationSlots({ redis, maxConcurrent: 2 });
    await slots.acquire("a");
    expect(await slots.acquire("a")).toBe("member_busy");
    expect(slots.inFlight()).toBe(1);
  });

  it("release is idempotent and never deletes a slot it does not own", async () => {
    const { redis, store } = fakeRedis();
    const slots = createDictationSlots({ redis, maxConcurrent: 2 });
    const a = await slots.acquire("a");
    if (typeof a !== "object") throw new Error("expected a slot");
    // The slot expired and someone else holds it now.
    store.set("ocw:dictation:inflight:a", "someone-else");
    await a.release();
    await a.release();
    expect(store.get("ocw:dictation:inflight:a")).toBe("someone-else");
    expect(slots.inFlight()).toBe(0);
  });

  it("with Redis down, the member slot holds in this instance's memory", async () => {
    const { redis } = fakeRedis({ down: true });
    const slots = createDictationSlots({ redis, maxConcurrent: 4 });
    const a = await slots.acquire("a");
    expect(typeof a).toBe("object");
    expect(await slots.acquire("a")).toBe("member_busy");
    if (typeof a === "object") await a.release();
    expect(typeof (await slots.acquire("a"))).toBe("object");
  });
});
