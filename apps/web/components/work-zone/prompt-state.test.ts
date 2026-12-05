import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkPrompt } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { isSteering, queuedPrompts, queuePositionLabel } from "./prompt-state";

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
