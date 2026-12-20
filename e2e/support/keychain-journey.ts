import { type APIRequestContext, expect } from "@playwright/test";
import { KeyUses, keyUseAction } from "../../packages/contracts/src/key-use.ts";
import { FAKE_URL } from "./bot-tools";
import { ownerProof } from "./owner-actions";

export async function localKeyCalls() {
  if (!FAKE_URL || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(FAKE_URL).hostname))
    throw new Error("A local test provider is required");
  const response = await fetch(`${FAKE_URL}/mcp-oauth/__stats`, { redirect: "error" });
  if (!response.ok) throw new Error("No local provider statistics");
  const { kc } = await response.json();
  if (
    !Number.isSafeInteger(kc?.authorized) ||
    !Number.isSafeInteger(kc?.rejected) ||
    !Number.isSafeInteger(kc?.tokenRequests)
  )
    throw new Error("Unavailable local call count");
  return {
    authorized: Number(kc.authorized),
    rejected: Number(kc.rejected),
    tokenRequests: Number(kc.tokenRequests),
  };
}
export async function currentUses(api: APIRequestContext) {
  const response = await api.get("/api/v1/keychain/uses");
  if (!response.ok()) throw new Error("Owner review unavailable");
  const state = KeyUses.safeParse(await response.json());
  if (!state.success) throw new Error("Invalid owner review");
  return state.data;
}
export async function allowPendingKey(api: APIRequestContext, password: string, itemId: string) {
  const item = (await currentUses(api)).pending.find((row) => row.item.id === itemId);
  if (!item) throw new Error("Missing private request");
  const data = { decision: "allow", actionHash: item.actionHash, scope: "once" };
  const headers = await ownerProof(
    api,
    password,
    await keyUseAction(item.id, item.item.revision, item.actionHash, "once"),
  );
  const result = await api.post(`/api/v1/keychain/uses/${item.id}/decision`, { data, headers });
  expect(result.status()).toBe(200);
}
