import { describe, expect, it, vi } from "vitest";
import { followElement } from "./use-toast-clearance";

/**
 * The clearance must follow the node behind the ref. The Agent section's work dialogue remounts the chat once the
 * interview strip leaves; watching the old, detached tray dropped the clearance to 0 and the "skipped" toast covered the
 * composer (33-11, chmu-agent-setup at 1024 and 768).
 */
describe("followElement", () => {
  const a = { id: "a" };
  const b = { id: "b" };

  it("starts watching the first node and keeps the same watch while the node stays", () => {
    const stop = vi.fn();
    const start = vi.fn(() => stop);
    const first = followElement(null, a, start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(a);
    expect(followElement(first, a, start)).toBe(first);
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
  });

  it("moves to a replacement node: stops the old watch first, then watches the new one", () => {
    const calls: string[] = [];
    const start = (el: { id: string }) => {
      calls.push(`start ${el.id}`);
      return () => calls.push(`stop ${el.id}`);
    };
    const next = followElement(followElement(null, a, start), b, start);
    expect(calls).toEqual(["start a", "stop a", "start b"]);
    expect(next?.el).toBe(b);
  });

  it("stops when the node goes away and does nothing without one", () => {
    const stop = vi.fn();
    const start = vi.fn(() => stop);
    expect(followElement(followElement(null, a, start), null, start)).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(followElement(null, null, start)).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("IN-08: restarts the watch for the same node when its edge changes, and keeps it while the edge stays", () => {
    const calls: string[] = [];
    const start = (edge: string) => (el: { id: string }) => {
      calls.push(`start ${el.id} ${edge}`);
      return () => calls.push(`stop ${el.id} ${edge}`);
    };
    const bottom = followElement(null, a, start("bottom"), "bottom");
    expect(followElement(bottom, a, start("bottom"), "bottom")).toBe(bottom);
    const top = followElement(bottom, a, start("top"), "top");
    expect(calls).toEqual(["start a bottom", "stop a bottom", "start a top"]);
    expect(top?.key).toBe("top");
  });
});
