import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { privateSessionKey, verifiedPrivateTurns } from "./subagent-lane.js";
import { testEvent } from "./testing-private-turn.js";

it("admits private work only on the exact OpenClaw release proved with this plugin", () => {
  const pin = readFileSync(new URL("../../../infra/openclaw/Dockerfile", import.meta.url), "utf8");
  const version = /^ARG OPENCLAW_IMAGE=ghcr\.io\/openclaw\/openclaw:([\d.]+)-slim@sha256:[a-f0-9]{64}$/m.exec(
    pin,
  )?.[1];
  expect(version).toBeDefined();
  expect(verifiedPrivateTurns(version)).toEqual({ helper: true, review: true });
  for (const unsupported of [undefined, null, {}, "", "2026.9.6", "2026.9.8", "2026.9.7-dev", " 2026.9.7"])
    expect(verifiedPrivateTurns(unsupported)).toBeUndefined();
});

it("keys one lane to one tenant, helper and agent and never reuses a review session", () => {
  const e = testEvent(),
    key = privateSessionKey(e);
  expect(key).toContain(`agent:ocw-${e.agentId}:`);
  expect(privateSessionKey({ ...e, eventId: randomUUID() })).toBe(key);
  expect(privateSessionKey({ ...e, laneId: randomUUID() })).not.toBe(key);
  expect(privateSessionKey({ ...e, agentId: randomUUID() })).not.toBe(key);
  expect(() => privateSessionKey({ ...e, organizationId: randomUUID() })).toThrow();
  const review = testEvent("agent.background.v1");
  expect(privateSessionKey(review)).not.toBe(privateSessionKey({ ...review, eventId: randomUUID() }));
});
