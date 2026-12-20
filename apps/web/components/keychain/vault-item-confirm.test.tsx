import { randomUUID } from "node:crypto";
import { vaultCreateAction, vaultUpdateAction } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { vaultPrivateChange } from "@/lib/keychain-queries";

afterEach(() => vi.unstubAllGlobals());
const body = {
  scope: "personal" as const,
  kind: "api_key" as const,
  name: "Demo",
  allowedHosts: ["api.example.test"],
  value: randomUUID(),
  injection: { header: "Authorization", scheme: "bearer" as const },
};
it("binds public choices without using any protected value in a digest", async () => {
  const original = await vaultCreateAction(body);
  expect(await vaultCreateAction({ ...body, value: randomUUID() })).toEqual(original);
  expect(await vaultCreateAction({ ...body, agentIds: [randomUUID()] })).not.toEqual(original);
  const id = randomUUID();
  expect(await vaultUpdateAction(id, 1, { secret: { kind: "api_key", value: body.value } })).toEqual(
    await vaultUpdateAction(id, 1, { secret: { kind: "api_key", value: randomUUID() } }),
  );
});
it("keeps key material outside queries, markup, diagnostics and the confirmation request", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const change = await vaultPrivateChange(null, body, vi.fn());
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(change).includes(body.value)).toBe(false);
  await expect(change.apply("proof", new AbortController().signal)).rejects.toMatchObject({ status: 409 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/v1\/keychain$/);
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: { "x-ocw-confirmation": "proof" },
  });
});
