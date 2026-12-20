import { expect, it } from "vitest";
import {
  botChatDisplayOrder,
  botQueueActions,
  composerMode,
  queueChipText,
  queueRefusalText,
  STEER_CONFIRM_KEY,
  silentBotSteerFailure,
  skipSteerConfirm,
  steerKeyAction,
} from "./bot-steer";

it("uses queue mode until both the live and waiting work are gone", () => {
  expect(composerMode({ running: false, queueCount: 0 })).toBe("send");
  for (const [running, queueCount] of [
    [true, 0],
    [false, 1],
  ] as const) {
    const mode = composerMode({ running, queueCount });
    expect(mode).toBe("queue");
    expect(steerKeyAction(mode, true)).toBe("steer");
    expect(steerKeyAction(mode, false)).toBe("run_next");
  }
  expect(steerKeyAction("send", true)).toBeNull();
  expect(silentBotSteerFailure("not_running")).toBe(true);
  expect(silentBotSteerFailure("not_queued")).toBe(false);
  expect(STEER_CONFIRM_KEY).toBe("ocw.steer.confirm");
  expect(skipSteerConfirm()).toBe(false);
});
it("keeps the first question and its answer together and puts waiting messages last in queue order", () => {
  const messages = [
    { seq: 1 },
    { seq: 2, shownAfterSeq: 5 },
    { seq: 3, botQueue: { state: "queued", position: 2 } },
    { seq: 4, botQueue: { state: "steering", position: 1 } },
    { seq: 5 },
    { seq: 6 },
  ] as const;
  expect(botChatDisplayOrder(messages).map((m) => m.seq)).toEqual([1, 5, 2, 6, 4, 3]);
  expect(messages[1].seq).toBe(2);
  expect(queueChipText({ state: "queued", position: 2 }, 3)).toBe("Queued · 2 of 3");
  expect(queueChipText({ state: "dispatched", position: 1 }, 0)).toBeNull();
});

it("orders several dispatches after the same sequence by delivery, including Run next", () => {
  const messages = [
    { seq: 1 },
    { seq: 2, shownAfterSeq: 5, botQueue: { state: "dispatched", position: 2 } },
    { seq: 3, shownAfterSeq: 5, botQueue: { state: "dispatched", position: 3 } },
    { seq: 4, shownAfterSeq: 5, botQueue: { state: "dispatched", position: 1 } },
    { seq: 5 },
  ] as const;
  expect(botChatDisplayOrder(messages).map((m) => m.seq)).toEqual([1, 5, 4, 2, 3]);
});

it("describes the action that lost a race without calling a removal a steer", () => {
  for (const action of ["remove", "run-next"] as const)
    expect(queueRefusalText(action, "not_queued")).toBe("Couldn't remove it from the queue. Try again.");
  expect(queueRefusalText("steer", "not_queued")).toBe("Only a queued message can be steered.");
});

it("typing can start before the next queue snapshot and must respect the cell capability", () => {
  expect(botQueueActions({ running: false, steerable: true }, 0, true)).toMatchObject({
    mode: "queue",
    canSteer: true,
    shortcut: "steer",
  });
  expect(botQueueActions({ running: false, steerable: false }, 0, true).shortcut).toBe("run_next");
  expect(botQueueActions({ running: false, steerable: true }, 1, false).canSteer).toBe(false);
  expect(botQueueActions({ running: false, steerable: true }, 0, false).shortcut).toBeNull();
});
