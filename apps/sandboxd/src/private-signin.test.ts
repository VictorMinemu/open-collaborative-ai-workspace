import { randomUUID } from "node:crypto";
import { PrivateSignInOperation, PrivateSignInResult } from "@ocw/contracts";
import { expect, it } from "vitest";
import { privateBrowserOperation } from "./private-signin";

const target = { orgId: randomUUID(), agentId: randomUUID() };
const request = () => ({
  target,
  contextId: randomUUID(),
  intent: "suspend" as const,
  generation: randomUUID(),
  origin: "https://signin.ocw.test" as const,
  serviceId: "ocw-signin-fixture" as const,
  serviceRevision: 1 as const,
  expiresAt: new Date(Date.now() + 110000).toISOString(),
});
it("accepts only the closed private command and exact acknowledgement without a field, script or output payload", () => {
  const input = request();
  expect(PrivateSignInOperation.safeParse(input).success).toBe(true);
  for (const part of [
    { input: "test" },
    { html: "test" },
    { intent: "query" },
    { origin: "https://sibling.ocw.test" },
    { serviceRevision: 2 },
    { token: randomUUID() },
    { selectors: ["input"] },
  ])
    expect(PrivateSignInOperation.safeParse({ ...input, ...part }).success).toBe(false);
  expect(
    PrivateSignInResult.safeParse({ generation: input.generation, status: "suppressed", image: "test" })
      .success,
  ).toBe(false);
});
it("invalidates subscribers and rejects late, foreign and duplicated acknowledgements", async () => {
  const input = request();
  let ended = 0;
  const ctx = {
    id: input.contextId,
    target,
    takeover: true,
    subscribers: new Set([
      {
        end() {
          ended++;
        },
      },
    ]),
    privateGeneration: null as string | null,
  };
  const ack = Promise.withResolvers<unknown>();
  const send = () => ack.promise;
  const state = () => ({ generation: input.generation, status: "suppressed" });
  await expect(
    privateBrowserOperation(ctx, { ...input, target: { ...target, orgId: randomUUID() } }, send),
  ).rejects.toThrow();
  await expect(privateBrowserOperation(ctx, { ...input, contextId: randomUUID() }, send)).rejects.toThrow();
  const first = privateBrowserOperation(ctx, input, send);
  expect(ended).toBe(1);
  expect(ctx.subscribers.size).toBe(0);
  await expect(privateBrowserOperation(ctx, input, send)).rejects.toThrow();
  ack.resolve(state());
  expect(await first).toEqual(state());
  await expect(
    privateBrowserOperation(ctx, { ...input, intent: "sign_in", generation: randomUUID() }, send),
  ).rejects.toThrow();
  const next = Promise.withResolvers<unknown>();
  const pending = privateBrowserOperation(ctx, { ...input, intent: "sign_in" }, () => next.promise);
  ctx.privateGeneration = null;
  next.resolve({ generation: input.generation, status: "confirmed" });
  await expect(pending).rejects.toThrow();
});
