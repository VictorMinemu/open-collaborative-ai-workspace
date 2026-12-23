import type { Tx } from "@ocw/db";
import { expect, it, vi } from "vitest";
import type { Core } from "../../../core";
import { connectionProviderFor, providerState } from "./registry";

function fakeCore(base: string | null) {
  return { env: { composioBaseUrl: base }, bus: { pub: {} } } as unknown as Core;
}

it("does not read storage or construct a provider when disabled", async () => {
  const core = fakeCore(null);
  expect(connectionProviderFor(core)).toBeNull();
  expect(await providerState({} as Tx, core)).toBe("unavailable");
});

it("memoises by env and reads the RLS-scoped state", async () => {
  const core = fakeCore("https://example.org");
  const provider = connectionProviderFor(core);
  expect(provider?.id).toBe("composio");
  expect(connectionProviderFor(core)).toBe(provider);
  const limit = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ status: "needs_key" }])
    .mockResolvedValueOnce([{ status: "on" }]);
  const tx = { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) } as unknown as Tx;
  for (const state of ["off", "needs_key", "on"]) expect(await providerState(tx, core)).toBe(state);
});
