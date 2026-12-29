import { describe, expect, it, vi } from "vitest";
import { CHAT_DRAG, droppedId, GROUP_DRAG, startDrag } from "./drag";

const CHAT = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b1";
const OTHER = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b2";
const drag = (data: Record<string, string>) =>
  startDrag({ dataTransfer: { setData: vi.fn(), effectAllowed: "none" } as unknown as DataTransfer }, data);

describe("a drop on the sidebar (ADR-0159)", () => {
  it("takes only the id of the drag this page started", () => {
    expect(droppedId(CHAT_DRAG, CHAT)).toBeNull();
    drag({ [CHAT_DRAG]: CHAT });
    expect(droppedId(CHAT_DRAG, CHAT)).toBe(CHAT);
    // Another page's value, or this page's under another type.
    expect(droppedId(CHAT_DRAG, OTHER)).toBeNull();
    expect(droppedId(GROUP_DRAG, CHAT)).toBeNull();
  });

  it("never takes something that is not a stable id, so a path can't be built from it", () => {
    drag({ [CHAT_DRAG]: "../groups" });
    expect(droppedId(CHAT_DRAG, "../groups")).toBeNull();
  });
});
