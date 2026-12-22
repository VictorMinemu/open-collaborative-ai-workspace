import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Notice } from "../../../packages/contracts/src/notices";
import type { Request } from "./identity";
import { changeNotice, noticeDestination, readNotice } from "./notice-actions";

it("opens advanced connection Settings from a current system notice", async () => {
  const seen: Notice = {
    ...item,
    kind: "connections.advanced_requested",
    source: "system",
    link: { kind: "advanced_connections" },
  };
  expect(await noticeDestination(async () => seen, seen)).toBe("/settings/connections#advanced");
});
const item: Notice = {
  id: randomUUID(),
  kind: "reminder",
  source: "reminder",
  agentId: null,
  title: "Review",
  body: null,
  link: null,
  state: "open",
  silent: false,
  seenAt: null,
  doneAt: null,
  snoozedUntil: null,
  createdAt: new Date().toISOString(),
};
it("fetches a notice before every owner change and verifies the live result before reporting success", async () => {
  const path = "/me/notices/" + item.id;
  for (const state of ["done", "seen", "snoozed"] as const) {
    const now = new Date().toISOString(),
      snoozedUntil = new Date(Date.now() + 3600000).toISOString();
    const update = state === "snoozed" ? { state, snoozedUntil } : { state };
    const after = {
      ...item,
      state,
      seenAt: now,
      doneAt: state === "done" ? now : null,
      snoozedUntil: state === "snoozed" ? snoozedUntil : null,
    };
    const send = vi
      .fn<Request>()
      .mockResolvedValueOnce(item)
      .mockResolvedValueOnce(after)
      .mockResolvedValueOnce(after);
    expect((await changeNotice(send, item, update)).state).toBe(state);
    expect(send.mock.calls).toEqual([
      ["GET", path],
      ["PATCH", path, update],
      ["GET", path],
    ]);
  }
});
it("drops a removed target, changed notice, unsafe path, invalid date, or foreign response", async () => {
  const occurrenceId = randomUUID(),
    visible = { ...item, link: { kind: "meeting", occurrenceId } as const };
  const send = vi.fn<Request>().mockResolvedValue(item);
  expect(await noticeDestination(send, visible)).toBeNull();
  expect(await noticeDestination(async () => visible, visible)).toBe(
    "/agent/meetings/" + occurrenceId + "?notice=" + item.id,
  );
  await expect(changeNotice(send, visible, { state: "seen" })).rejects.toThrow();
  await expect(changeNotice(send, item, { state: "snoozed", snoozedUntil: "yesterday" })).rejects.toThrow();
  expect(send.mock.calls.every(([m]) => m === "GET")).toBe(true);
  await expect(readNotice(send, "../other")).rejects.toThrow();
  await expect(readNotice(async () => ({ ...item, id: randomUUID() }), item.id)).rejects.toThrow();
  await expect(
    readNotice(async () => ({ ...item, link: { kind: "url", url: "https://example.test" } }), item.id),
  ).rejects.toThrow();
});
it("never resends a patch after an ambiguous response", async () => {
  const send = vi.fn<Request>().mockResolvedValueOnce(item).mockRejectedValueOnce(Error("offline"));
  await expect(changeNotice(send, item, { state: "done" })).rejects.toThrow();
  expect(send.mock.calls.filter(([m]) => m === "PATCH")).toHaveLength(1);
});

it("constructs the automation owner's canonical page and never guesses a conversation kind", async () => {
  const automationId = randomUUID();
  const shown = { ...item, link: { kind: "automation", automationId } as const };
  expect(await noticeDestination(async () => shown, shown)).toEqual("/bots/automations?edit=" + automationId);
  const msg = {
    ...item,
    link: { kind: "message", conversationId: randomUUID(), messageId: randomUUID() } as const,
  };
  expect(await noticeDestination(async () => msg, msg)).toEqual("/agent/notices");
});
