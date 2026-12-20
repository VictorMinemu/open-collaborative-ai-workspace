import { describe, expect, it, vi } from "vitest";
import { phoneTapPoint } from "./phone-tap";

const target = { x: 100, y: 320, context: "fixture" };

function sheet() {
  const area = { getBoundingClientRect: () => ({ width: 390, height: 660 }) };
  const image = {
    naturalWidth: 390,
    naturalHeight: 660,
    complete: true,
    getBoundingClientRect: () => ({ left: 0, top: 70, width: 390, height: 660 }),
  };
  const view = { getAttribute: (key: string) => (key === "data-context" ? "fixture" : "controlling") };
  const hit = vi.fn<() => Element | null>();
  // Only geometry, lease state and the hit test are available to the measurement.
  const frame = {
    isConnected: true,
    getAttribute: () => "true",
    closest: (selector: string) => (selector.includes("live-full-area") ? area : view),
    querySelector: () => image,
    ownerDocument: { elementFromPoint: hit },
  } as unknown as Element;
  hit.mockReturnValue(frame);
  return { frame, image, hit };
}

describe("measured phone tap", () => {
  it("withholds the tap for a stale thumbnail until the active viewport is drawn", () => {
    const { frame, image, hit } = sheet();
    image.naturalWidth = 960;
    image.naturalHeight = 600;
    expect(phoneTapPoint(frame, target)).toBeNull();
    image.naturalWidth = 390;
    expect(phoneTapPoint(frame, target)).toBeNull();
    image.naturalHeight = 660;
    image.complete = false;
    expect(phoneTapPoint(frame, target)).toBeNull();
    expect(hit).not.toHaveBeenCalled();
    image.complete = true;
    expect(phoneTapPoint(frame, target)).toEqual({ x: 100, y: 390 });
    expect(hit).toHaveBeenCalledWith(100, 390);
  });
  it("requires the original control session and its frame at the tap point", () => {
    const { frame, hit } = sheet();
    expect(phoneTapPoint(frame, { ...target, context: "another" })).toBeNull();
    expect(phoneTapPoint(frame, { ...target, x: 390 })).toBeNull();
    hit.mockReturnValueOnce(null);
    expect(phoneTapPoint(frame, target)).toBeNull();
    hit.mockReturnValueOnce(sheet().frame);
    expect(phoneTapPoint(frame, target)).toBeNull();
    expect(phoneTapPoint(frame, target)).toEqual({ x: 100, y: 390 });
  });
});
