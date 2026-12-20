import { EventTypes, type Message } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { applyQueueFrame, botQueueKey, resolveQueueItems } from "@/lib/bot-queue-queries";
import { botSettingsKey } from "@/lib/bot-settings-queries";
import { SteerConfirmBody } from "./steer-confirm";

const id = "ff700001-bbbb-4444-8000-dddddddd0001";
it("refreshes only a matching chat on the user's ids-only queue event", () => {
  const qc = new QueryClient();
  qc.setQueryData(botQueueKey(id), { running: true });
  qc.setQueryData(botSettingsKey(id), {});
  qc.setQueryData(botSettingsKey("other"), {});
  const ping = (data: unknown) =>
    applyQueueFrame(qc, id, {
      op: "ev",
      topic: "user:a",
      type: EventTypes.botChatQueueChanged,
      seq: 1,
      data,
    });
  expect(ping({ conversationId: "no" })).toBe(false);
  expect(ping({ conversationId: id, body: "unsafe" })).toBe(false);
  expect(qc.getQueryState(botQueueKey(id))?.isInvalidated).toBe(false);
  expect(ping({ conversationId: id })).toBe(true);
  expect(qc.getQueryState(botQueueKey(id))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(botSettingsKey(id))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(botSettingsKey("other"))?.isInvalidated).toBe(false);
});
it("a current queue state wins over a stale message snapshot; older permanent chips survive", () => {
  const list = [
    { id: "m", seq: 1, botQueue: { state: "queued", position: 1, hasContext: false } },
    { id: "n", seq: 2, botQueue: { state: "expired", position: 2, hasContext: false } },
  ] as Message[];
  const items = [
    {
      messageId: "m",
      state: "steered" as const,
      position: 0,
      hasContext: false,
      steerRequestedAt: null,
      intoEventId: "turn",
    },
  ];
  expect(resolveQueueItems(list, items).map((m) => m.botQueue?.state)).toEqual(["steered", "expired"]);
  expect(renderToStaticMarkup(<SteerConfirmBody steer={() => {}} keep={() => {}} />)).toContain(
    "Keep queued",
  );
});
