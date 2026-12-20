import { expect, it } from "vitest";
import { allIdle, closeAllIfIdle } from "../maintenance/all-gates.js";
import { RuntimeGate } from "../maintenance/gate.js";
import { FolderBusy } from "./busy.js";

it("holds all restart paths while publishing or awaiting a receipt and refuses new work in a hold", async () => {
  const busy = new FolderBusy();
  const gates = new Map([["codex" as const, new RuntimeGate(() => busy.count)]]);
  const gate = gates.get("codex")!;
  await busy.run(gates, async () => {
    expect(closeAllIfIdle(gates, () => 0)).toBe(false);
    expect(gate.closeIfIdle(() => 0)).toBe(false);
    busy.hold("pending");
  });
  expect(allIdle(gates, () => 0)).toBe(false);
  busy.release("pending");
  expect(closeAllIfIdle(gates, () => 0)).toBe(true);
  await expect(busy.run(gates, async () => true)).rejects.toThrow("busy");
  gate.open();
  expect(await busy.run(gates, async () => true)).toBe(true);
});
