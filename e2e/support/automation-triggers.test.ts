import type { APIRequestContext } from "@playwright/test";
import { expect, it } from "vitest";
import { vaultCreateAction } from "../../packages/contracts/src/keychain";
import { PRIVATE_CONFIRMATION_HEADER } from "../../packages/contracts/src/private-action";
import { createKeychainBasicItem } from "./automation-triggers";

const item = { name: "Mail fixture", username: "local", password: "fixture-only", hosts: ["greenmail:3993"] };

function fakeOwner(confirm: boolean, create: boolean) {
  const calls: { path: string; data: unknown; headers?: Record<string, string> }[] = [];
  const proof = "a".repeat(43);
  const api = {
    async post(path: string, options: { data: unknown; headers?: Record<string, string> }) {
      calls.push({ path, ...options });
      const first = path === "/api/v1/me/private-actions";
      return {
        ok: () => (first ? confirm : create),
        status: () => (first ? 200 : create ? 201 : 403),
        text: async () => {
          throw new Error("A failed request body must stay private");
        },
        json: async () =>
          first ? { proof, expiresAt: new Date(Date.now() + 60000).toISOString() } : { id: "fixture" },
      };
    },
  } as unknown as APIRequestContext;
  return { api, calls, proof };
}

it("confirms the current user's exact mailbox item and uses the proof only on creation", async () => {
  const { api, calls, proof } = fakeOwner(true, true);
  expect(await createKeychainBasicItem(api, item, "owner-fixture")).toMatchObject({ id: "fixture" });
  const data = {
    kind: "basic",
    scope: "personal",
    name: item.name,
    allowedHosts: item.hosts,
    username: item.username,
    password: item.password,
  };
  expect(calls).toEqual([
    {
      path: "/api/v1/me/private-actions",
      data: { currentPassword: "owner-fixture", action: await vaultCreateAction(data) },
    },
    { path: "/api/v1/keychain", data, headers: { [PRIVATE_CONFIRMATION_HEADER]: proof } },
  ]);
});

it("stops before creation on a denied proof and never reads a failure body", async () => {
  const denied = fakeOwner(false, false);
  await expect(createKeychainBasicItem(denied.api, item, "owner-fixture")).rejects.toThrow(
    "Private fixture confirmation failed",
  );
  expect(denied.calls).toHaveLength(1);
  const refused = fakeOwner(true, false);
  await expect(createKeychainBasicItem(refused.api, item, "owner-fixture")).rejects.toThrow(
    "Mailbox fixture creation failed (403)",
  );
  expect(refused.calls).toHaveLength(2);
});
