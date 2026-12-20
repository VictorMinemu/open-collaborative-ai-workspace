import { expect, it } from "vitest";
import { submitTelegram } from "./telegram-send";

it("allows only explicit unsent throttling to retry and treats unproven results as unknown", async () => {
  const deadline = Date.now() + 3000;
  const call = (value: unknown, expiresAt = deadline) =>
    submitTelegram({ send: async () => value } as Parameters<typeof submitTelegram>[0], {
      peer: "123456",
      text: "Fixture",
      expiresAt,
    });
  expect(await call({ reason: "rate_limit", retryAfter: 22 })).toEqual({ kind: "throttled", retryAfter: 22 });
  expect(await call({ reason: "invalid_token" })).toEqual({ kind: "invalid" });
  expect(await call({ reason: "unknown" })).toEqual({ kind: "unknown" });
  expect(await call({ data: { message_id: 1, chat: { id: 1, type: "private" } } })).toEqual({
    kind: "unknown",
  });
  expect(await call({ data: { message_id: 7, chat: { id: 123456, type: "private" } } })).toEqual({
    kind: "submitted",
    providerId: "7",
  });
  expect(await call({}, 0)).toEqual({ kind: "refused" });
});

it("binds each drained Telegram submission to the exact account, epoch and intent and consumes it before I/O", async () => {
  const { prepareTelegram } = await import("./telegram-send");
  let calls = 0,
    active = true;
  const client = {
    send: async () => {
      calls++;
      return { reason: "unknown" as const };
    },
  };
  const scope = { epoch: 4, linkId: "link", outboxId: "out" };
  const permit = {
    ...scope,
    text: "Fixture",
    peer: "123456",
    providerId: "sender",
    attemptId: "attempt",
    expiresAt: Date.now() + 3000,
    digest: "digest",
  };
  const prepare = () => prepareTelegram(client, scope, () => active);
  for (const patch of [{ epoch: 5 }, { linkId: "other" }, { outboxId: "other" }]) {
    const ticket = prepare();
    expect(await ticket.submit({ ...permit, ...patch })).toEqual({ kind: "refused" });
    expect(await ticket.submit(permit)).toEqual({ kind: "refused" });
  }
  active = false;
  expect(await prepare().submit(permit)).toEqual({ kind: "refused" });
  active = true;
  const ticket = prepare();
  const results = await Promise.all([ticket.submit(permit), ticket.submit(permit)]);
  expect(results).toEqual([{ kind: "unknown" }, { kind: "refused" }]);
  expect(calls).toBe(1);
});
