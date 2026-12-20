import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { vaultAgentsAction, vaultCreateAction } from "../../packages/contracts/src/keychain.ts";
import {
  PRIVATE_CONFIRMATION_HEADER,
  type PrivateAction,
  PrivateActionProof,
} from "../../packages/contracts/src/private-action.ts";

export async function ownerProof(api: APIRequestContext, currentPassword: string, action: PrivateAction) {
  const response = await api.post("/api/v1/me/private-actions", { data: { currentPassword, action } });
  if (!response.ok()) throw new Error("Private fixture confirmation failed");
  const data = PrivateActionProof.safeParse(await response.json());
  if (!data.success) throw new Error("Invalid private confirmation");
  return { [PRIVATE_CONFIRMATION_HEADER]: data.data.proof };
}
export async function createFixtureKey(
  api: APIRequestContext,
  password: string,
  { data }: { data: unknown },
) {
  const headers = await ownerProof(api, password, await vaultCreateAction(data));
  return api.post("/api/v1/keychain", { data, headers });
}
export async function grantFixtureKey(
  api: APIRequestContext,
  password: string,
  id: string,
  revision: number,
  agentIds: string[],
) {
  const headers = await ownerProof(api, password, await vaultAgentsAction(id, revision, agentIds));
  return api.put(`/api/v1/keychain/${id}/agents`, {
    data: { agentIds, expectedRevision: revision },
    headers,
  });
}
export async function confirmChange(page: Page, password: string) {
  const dialog = page.getByTestId("private-confirmation");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("private-password").fill(password);
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(dialog).toBeHidden();
}
export async function markerAbsent(page: Page, marker: string) {
  const leaked = await page.evaluate((value) => document.documentElement.outerHTML.includes(value), marker);
  expect(leaked, "protected material reached the page").toBe(false);
}
