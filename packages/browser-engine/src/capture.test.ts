import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startScreencast } from "./capture.mjs";

/** The screencast's rate (07.8-07, D-06; ADR-0153: more frames while a person controls the page). */

function page() {
  let handler: (frame: { sessionId: number; data: string }) => void = () => {};
  const sent: string[] = [];
  const cdp = {
    send: vi.fn(async (method: string) => {
      sent.push(method);
      return {};
    }),
    on: (_event: string, h: typeof handler) => {
      handler = h;
    },
    off: vi.fn(),
  };
  let n = 0;
  return { cdp, sent, paint: () => handler({ sessionId: 1, data: Buffer.from([n++]).toString("base64") }) };
}

const SIZE = { maxWidth: 960, maxHeight: 600, quality: 55 };

describe("startScreencast", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks a rate function again for every frame, so taking control speeds a running stream up", async () => {
    const p = page();
    let fps = 8;
    const at: number[] = [];
    const stop = await startScreencast(p.cdp as never, { ...SIZE, fps: () => fps }, () =>
      at.push(Date.now()),
    );
    const second = async () => {
      const from = at.length;
      for (let i = 0; i < 100; i++) {
        p.paint();
        await vi.advanceTimersByTimeAsync(10);
      }
      return at.length - from;
    };
    await second();
    expect(await second()).toBeLessThanOrEqual(8);
    fps = 20;
    const fast = await second();
    expect(fast).toBeGreaterThanOrEqual(16);
    expect(fast).toBeLessThanOrEqual(20);
    await stop();
  });

  it("delivers the last frame of a page that stopped changing, and nothing after stop()", async () => {
    const p = page();
    const got: number[] = [];
    const stop = await startScreencast(p.cdp as never, { ...SIZE, fps: 8 }, (jpeg) =>
      got.push(jpeg[0] as number),
    );
    p.paint();
    p.paint();
    p.paint();
    await vi.advanceTimersByTimeAsync(200);
    expect(got).toEqual([0, 2]);
    p.paint();
    p.paint();
    await stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(got).toEqual([0, 2]);
    // Chromium keeps producing: every frame was confirmed, the dropped ones too.
    expect(p.sent.filter((m) => m === "Page.screencastFrameAck")).toHaveLength(5);
  });
});
