import { afterEach, describe, expect, it } from "vitest";
import {
  dispatchTour,
  endTour,
  IDLE_TOUR,
  keyAction,
  startTour,
  type TourRun,
  tourReducer,
  useTour,
} from "./tour-model";
import type { TourStep } from "./tour-steps";

/** Phase 35 (D-08, D-11; UI-SPEC § 4.1, § 4.3, § 4.4): the tour's state machine and its in-memory store. */
const step = (id: TourStep["id"]): TourStep => ({
  id,
  anchor: `a-${id}`,
  anchors: [`a-${id}`],
  side: "right",
  drawer: false,
  title: id,
  body: id,
});
const steps = [step("alter"), step("pending"), step("docs")];
const running = (index = 0): TourRun => ({ status: "running", origin: "menu", steps, index });

describe("tourReducer", () => {
  it("starts, begins at step 1 and moves forward and back without going before step 1", () => {
    const started = tourReducer(IDLE_TOUR, { type: "start", origin: "menu" });
    expect(started).toMatchObject({ status: "starting", origin: "menu", steps: [], index: 0 });
    const begun = tourReducer(started, { type: "begin", steps });
    expect(begun).toMatchObject({ status: "running", index: 0, steps });
    const second = tourReducer(begun, { type: "next" });
    expect(second.index).toBe(1);
    expect(tourReducer(second, { type: "back" }).index).toBe(0);
    expect(tourReducer(begun, { type: "back" })).toEqual(begun);
  });

  it("turns Next on the last step into done", () => {
    expect(tourReducer(running(2), { type: "next" })).toMatchObject({ status: "done", index: 2 });
  });

  it("skips from any running step", () => {
    for (const index of [0, 1, 2])
      expect(tourReducer(running(index), { type: "skip" }).status).toBe("skipped");
  });

  it("ignores every action but start once done or skipped", () => {
    for (const status of ["done", "skipped"] as const) {
      const ended: TourRun = { ...running(1), status };
      for (const action of [
        { type: "next" },
        { type: "back" },
        { type: "skip" },
        { type: "drop", id: "pending" },
        { type: "begin", steps },
      ] as const) {
        expect(tourReducer(ended, action)).toBe(ended);
      }
      expect(tourReducer(ended, { type: "start", origin: "toast" })).toMatchObject({
        status: "starting",
        origin: "toast",
      });
    }
  });

  it("begins only from starting", () => {
    expect(tourReducer(IDLE_TOUR, { type: "begin", steps })).toBe(IDLE_TOUR);
    expect(tourReducer(running(1), { type: "begin", steps: [step("alter")] })).toEqual(running(1));
  });

  it("an empty list ends the tour as done at once", () => {
    const started = tourReducer(IDLE_TOUR, { type: "start", origin: "auto" });
    expect(tourReducer(started, { type: "begin", steps: [] }).status).toBe("done");
  });

  it("drops the current step and points at the next, so the count drops by one", () => {
    const dropped = tourReducer(running(1), { type: "drop", id: "pending" });
    expect(dropped.steps.map((s) => s.id)).toEqual(["alter", "docs"]);
    expect(dropped).toMatchObject({ status: "running", index: 1 });
    expect(dropped.steps[dropped.index]?.id).toBe("docs");
  });

  it("dropping an earlier step keeps the current one in view", () => {
    const dropped = tourReducer(running(2), { type: "drop", id: "alter" });
    expect(dropped.steps[dropped.index]?.id).toBe("docs");
  });

  it("dropping the last step while on it ends the tour as done", () => {
    const dropped = tourReducer(running(2), { type: "drop", id: "docs" });
    expect(dropped.status).toBe("done");
    const lone: TourRun = { ...running(0), steps: [step("alter")] };
    expect(tourReducer(lone, { type: "drop", id: "alter" })).toMatchObject({ status: "done", steps: [] });
  });

  it("dropping an id not in the list changes nothing", () => {
    const run = running(1);
    expect(tourReducer(run, { type: "drop", id: "settings" })).toBe(run);
  });
});

describe("keyAction", () => {
  it("maps → ← Esc to next, back and skip", () => {
    expect(keyAction("ArrowRight")).toEqual({ type: "next" });
    expect(keyAction("ArrowLeft")).toEqual({ type: "back" });
    expect(keyAction("Escape")).toEqual({ type: "skip" });
    for (const key of ["Enter", " ", "Tab", "a", "ArrowUp"]) expect(keyAction(key)).toBeNull();
  });
});

describe("the tour store", () => {
  afterEach(() => endTour());

  it("starts with its origin, ignores a second start while one runs and resets on end", () => {
    startTour("auto");
    expect(useTour.getState().run).toMatchObject({ status: "starting", origin: "auto" });
    dispatchTour({ type: "begin", steps });
    startTour("menu");
    expect(useTour.getState().run).toMatchObject({ status: "running", origin: "auto", index: 0 });
    dispatchTour({ type: "next" });
    expect(useTour.getState().run.index).toBe(1);
    endTour();
    expect(useTour.getState().run).toEqual(IDLE_TOUR);
  });

  it("a start while starting is ignored too; after done a re-run starts again", () => {
    startTour("toast");
    startTour("menu");
    expect(useTour.getState().run.origin).toBe("toast");
    dispatchTour({ type: "begin", steps });
    dispatchTour({ type: "skip" });
    startTour("menu");
    expect(useTour.getState().run).toMatchObject({ status: "starting", origin: "menu" });
  });
});
