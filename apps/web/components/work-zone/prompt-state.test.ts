import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkPrompt } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  isSteering,
  normalQueuePosition,
  queuedPrompts,
  queueOperation,
  queuePositionLabel,
  queueRow,
} from "./prompt-state";

/**
 * 07.13.1.1.6 review WR-08: what a prompt's state says, shared by the timeline model and the steer helpers without an
 * import cycle between them, and without the API client in the model's import graph.
 */

const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
const imports = (file: string) => [...source(file).matchAll(/from "([^"]+)"/g)].map((m) => m[1]);

const prompt = (id: string, over: Partial<WorkPrompt> = {}): WorkPrompt =>
  ({
    id,
    status: "queued",
    position: 0,
    createdAt: "2026-12-04T10:00:00.000Z",
    steeredInto: null,
    ...over,
  }) as WorkPrompt;

describe("prompt-state (review WR-08)", () => {
  it("depends on nothing but the contracts' types", () => {
    expect(imports("prompt-state.ts")).toEqual(["@ocw/contracts"]);
  });

  it("the model never imports steer.ts or the API client; steer.ts never imports the model", () => {
    expect(imports("timeline-model.ts")).not.toContain("./steer");
    expect(source("timeline-model.ts")).not.toContain("@/lib/api");
    expect(imports("steer.ts")).not.toContain("./timeline-model");
  });

  it("keeps the helpers' behaviour", () => {
    expect(isSteering(prompt("a", { status: "dispatched", steeredInto: "p" }))).toBe(true);
    expect(isSteering(prompt("a", { status: "running", steeredInto: "p" }))).toBe(false);
    const queued = queuedPrompts([
      prompt("b", { position: 2 }),
      prompt("a", { position: 1 }),
      prompt("x", { status: "running" }),
    ]);
    expect(queued.map((p) => p.id)).toEqual(["a", "b"]);
    expect(queuePositionLabel(1)).toBe("#1 in queue");
  });
});

it("binds each action to a granted waiting row and the two displayed versions", () => {
  const row = prompt("p", { version: 4 });
  const actions = {
    p: { edit: false, reorder: false, cancel: false, priority: false, runNext: true, steer: false },
  };
  const grant = queueRow(row, 12, actions);
  expect(grant?.rights).toEqual(actions.p);
  if (!grant) throw new Error("Missing granted target");
  const operation = queueOperation(grant.target);
  expect(operation).toEqual({
    id: "p",
    expectedVersion: 4,
    expectedQueueRevision: 12,
    operationId: expect.any(String),
  });
  expect(queueOperation(grant.target).operationId).not.toBe(operation.operationId);
  expect(queueRow(row, 12, {})).toBeUndefined();
  expect(queueRow(row, undefined, actions)).toBeUndefined();
  expect(queueRow(prompt("p"), 12, actions)).toBeUndefined();
  expect(queueRow({ ...row, status: "running" }, 12, actions)).toBeUndefined();
  expect(queueRow({ ...row, steeredInto: "turn" }, 12, actions)).toBeUndefined();
});

it("uses one canonical order for a pin, bands, replay ties and the waiting subset", () => {
  const rows = [
    prompt("done", { status: "completed" }),
    prompt("lo", { priority: "low" }),
    prompt("z"),
    prompt("hi", { priority: "high" }),
    prompt("pin", { priority: "low", runNext: true }),
    prompt("a"),
    prompt("joining", { status: "dispatched", steeredInto: "running" }),
    prompt("bad", { status: "queued", steeredInto: "running" }),
    prompt("running", { status: "running" }),
  ];
  expect(queuedPrompts(rows).map((p) => p.id)).toEqual(["pin", "hi", "a", "z", "lo"]);
  expect(rows[0]?.id).toBe("done");
});

it("predicts a new Normal prompt ahead of Low unless pinned, only on a confirmed queue", () => {
  const low = prompt("lo", { priority: "low" });
  const waiting = queuedPrompts([low, prompt("running", { status: "running" })]);
  expect(normalQueuePosition(waiting, true)).toBe(1);
  expect(waiting).toHaveLength(1);
  expect(normalQueuePosition(waiting, false)).toBeUndefined();
  expect(normalQueuePosition([{ ...low, runNext: true }], true)).toBe(2);
  expect(normalQueuePosition([prompt("hi", { priority: "high" }), prompt("normal"), low], true)).toBe(3);
});
