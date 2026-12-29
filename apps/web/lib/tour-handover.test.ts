import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaveTourHandover, shouldOfferTour, takeTourHandover, useTourHandover } from "./tour-handover";

/**
 * Phase 35 (D-11, UI-SPEC § 2.3, § 4.1): the stage hands the auto tour to the chat once, in memory, for one viewer and
 * one conversation, for two minutes at most.
 */

const A = "viewer-a";
const B = "viewer-b";
const X = "conversation-x";
const Y = "conversation-y";

beforeEach(() => {
  vi.useFakeTimers();
  useTourHandover.setState({ pending: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the tour hand-over", () => {
  it("is taken once by the same viewer in the same conversation", () => {
    leaveTourHandover({ viewer: A, conversationId: X });
    expect(takeTourHandover({ viewer: B, conversationId: X })).toBe(false);
    expect(takeTourHandover({ viewer: A, conversationId: Y })).toBe(false);
    expect(takeTourHandover({ viewer: A, conversationId: X })).toBe(true);
    expect(takeTourHandover({ viewer: A, conversationId: X })).toBe(false);
  });

  it("expires after two minutes", () => {
    leaveTourHandover({ viewer: A, conversationId: X });
    vi.advanceTimersByTime(119_999);
    expect(useTourHandover.getState().pending).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(takeTourHandover({ viewer: A, conversationId: X })).toBe(false);
  });

  it("lets a newer hand-over outlive the older one's timer", () => {
    leaveTourHandover({ viewer: A, conversationId: X });
    vi.advanceTimersByTime(60_000);
    leaveTourHandover({ viewer: A, conversationId: Y });
    vi.advanceTimersByTime(60_000);
    expect(takeTourHandover({ viewer: A, conversationId: Y })).toBe(true);
  });
});

describe("shouldOfferTour", () => {
  it("is true only for an observed running → done with no stored tour", () => {
    expect(shouldOfferTour({ before: "running", after: "done", tour: null })).toBe(true);
    expect(shouldOfferTour({ before: "running", after: "done", tour: { state: "done" } })).toBe(false);
    expect(shouldOfferTour({ before: "running", after: "done", tour: { state: "skipped" } })).toBe(false);
    expect(shouldOfferTour({ before: "running", after: "done", tour: undefined })).toBe(false);
    expect(shouldOfferTour({ before: undefined, after: "done", tour: null })).toBe(false);
    expect(shouldOfferTour({ before: "done", after: "done", tour: null })).toBe(false);
    expect(shouldOfferTour({ before: "running", after: "skipped", tour: null })).toBe(false);
    expect(shouldOfferTour({ before: null, after: "done", tour: null })).toBe(false);
  });
});
