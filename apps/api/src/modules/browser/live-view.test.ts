import type { LiveInputFrame } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { coalesceInput, FrameSlot } from "./live-view";

/**
 * Drop-on-slow (P-08, T-07.8-16-06): a viewer's one-frame slot. A write in flight blocks the next one; meanwhile only
 * the newest frame waits, so a slow socket never queues more than the frame being written plus one, and it catches up
 * with the latest frame, never with a backlog.
 */

function sink() {
  const written: number[] = [];
  const pending: Array<() => void> = [];
  return {
    written,
    pending,
    s: {
      bufferedAmount: 0,
      open: () => true,
      write(frame: Uint8Array, done: () => void) {
        written.push(frame[0] as number);
        pending.push(done);
      },
    },
  };
}

const frame = (n: number) => new Uint8Array([n]);

describe("FrameSlot (drop-on-slow)", () => {
  it("a viewer that confirms frames has at most two on the way, then gets the latest (ADR-0153)", () => {
    const k = sink();
    const slot = new FrameSlot(k.s);
    const offer = (n: number) => {
      slot.offer(frame(n));
      k.pending.shift()?.();
    };
    offer(1);
    slot.ack();
    offer(2);
    offer(3);
    // Two on the way: the socket takes more, but they would only arrive late.
    offer(4);
    offer(5);
    expect(k.written).toEqual([1, 2, 3]);
    slot.ack();
    expect(k.written).toEqual([1, 2, 3, 5]);
    k.pending.shift()?.();
    // More confirmations than frames give no credit.
    for (let i = 0; i < 9; i++) slot.ack();
    for (let i = 6; i <= 9; i++) offer(i);
    expect(k.written).toEqual([1, 2, 3, 5, 6, 7]);
  });

  it("a fast socket receives every frame in order", () => {
    const k = sink();
    const slot = new FrameSlot(k.s);
    for (let i = 1; i <= 5; i++) {
      slot.offer(frame(i));
      k.pending.shift()?.();
    }
    expect(k.written).toEqual([1, 2, 3, 4, 5]);
    expect(slot.dropped).toBe(0);
  });

  it("on a link that needs longer than a frame's turn, only one frame travels, so the next is the newest (ADR-0153)", () => {
    const k = sink();
    let at = 0;
    const slot = new FrameSlot(k.s, () => at);
    const offer = (n: number) => {
      slot.offer(frame(n));
      k.pending.shift()?.();
    };
    const ackAt = (ms: number) => {
      at = ms;
      slot.ack();
    };
    slot.answered(80);
    offer(1);
    ackAt(0);
    // 80 ms of delay, 250 ms for the bytes: the link is what the frame waits for.
    offer(2);
    ackAt(330);
    offer(3);
    offer(4);
    offer(5);
    expect(k.written).toEqual([1, 2, 3]);
    ackAt(660);
    expect(k.written).toEqual([1, 2, 3, 5]);
    k.pending.shift()?.();
    // The link got fast (the delay stays): two travel again.
    ackAt(745);
    offer(6);
    offer(7);
    offer(8);
    expect(k.written).toEqual([1, 2, 3, 5, 6, 7]);
  });

  it("when the link's delay weighs as much as its bandwidth, two frames travel: one would leave it idle (ADR-0153)", () => {
    const k = sink();
    let at = 0;
    const slot = new FrameSlot(k.s, () => at);
    const offer = (n: number) => {
      slot.offer(frame(n));
      k.pending.shift()?.();
    };
    slot.answered(80);
    offer(1);
    slot.ack();
    offer(2);
    // 80 ms of delay and 125 ms for the bytes.
    at = 205;
    slot.ack();
    offer(3);
    offer(4);
    offer(5);
    expect(k.written).toEqual([1, 2, 3, 4]);
  });

  it("a stalled socket keeps one waiting frame, the latest; it is written once the stall ends", () => {
    const k = sink();
    const slot = new FrameSlot(k.s);
    slot.offer(frame(1));
    for (let i = 2; i <= 40; i++) slot.offer(frame(i));
    expect(k.written).toEqual([1]);
    expect(slot.dropped).toBe(38);
    k.pending.shift()?.();
    expect(k.written).toEqual([1, 40]);
    k.pending.shift()?.();
    expect(k.written).toEqual([1, 40]);
    expect(slot.sent).toBe(2);
  });

  it("the privacy gate is asked when the frame is handed to the socket: a frame that waited while the page turned private is dropped (proof pipeline 55)", () => {
    const k = sink();
    let allowed = true;
    const slot = new FrameSlot({ ...k.s, allowed: () => allowed });
    slot.offer(frame(1));
    // Frame 2 waits behind the slow write of frame 1; the page turns private before its turn.
    slot.offer(frame(2));
    allowed = false;
    k.pending.shift()?.();
    expect(k.written).toEqual([1]);
    expect(slot.dropped).toBe(1);
    // Nothing is kept for later either: once the gate opens again, only a new frame is written.
    allowed = true;
    k.pending.shift()?.();
    expect(k.written).toEqual([1]);
    slot.offer(frame(3));
    expect(k.written).toEqual([1, 3]);
  });

  it("a closed socket is never written; clear() drops the waiting frame (the privacy filter turned it off)", () => {
    const k = sink();
    let open = true;
    const slot = new FrameSlot({ ...k.s, open: () => open });
    slot.offer(frame(1));
    slot.offer(frame(2));
    slot.clear();
    k.pending.shift()?.();
    expect(k.written).toEqual([1]);
    open = false;
    slot.offer(frame(3));
    expect(k.written).toEqual([1]);
  });
});

describe("coalesceInput (ADR-0153)", () => {
  const move = (x: number): LiveInputFrame => ({ type: "mouse", event: "move", x, y: 1, button: "none" });
  const click = (event: "down" | "up"): LiveInputFrame => ({
    type: "mouse",
    event,
    x: 5,
    y: 1,
    button: "left",
  });
  const wheel = (dy: number, x = 1): LiveInputFrame => ({ type: "wheel", x, y: 1, dx: 0, dy });
  const queued = (...events: LiveInputFrame[]) => {
    const queue: LiveInputFrame[] = [];
    for (const event of events) coalesceInput(queue, event);
    return queue;
  };

  it("waiting moves become the last one, never across a click, so a click lands where the pointer was", () => {
    expect(queued(move(1), move(2), move(3), click("down"), move(4), move(5), click("up"))).toEqual([
      move(3),
      click("down"),
      move(5),
      click("up"),
    ]);
  });

  it("waiting scrolls at one place add up within the contract's bound; keys and text are never joined", () => {
    expect(queued(wheel(10), wheel(20), wheel(5, 2))).toEqual([wheel(30), wheel(5, 2)]);
    expect(queued(wheel(9_000), wheel(9_000))).toEqual([wheel(10_000)]);
    const text: LiveInputFrame = { type: "text", text: "a" };
    expect(queued(text, text, move(1), text)).toHaveLength(4);
  });
});
