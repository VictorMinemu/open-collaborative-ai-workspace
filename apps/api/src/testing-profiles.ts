import { randomUUID } from "node:crypto";
import { CreateSignInProfile, SignInProfiles, signInCreateAction } from "@ocw/contracts";
import type { TestClient } from "./testing";
import { privateProof } from "./testing-vault";

export const profilePath = "/api/v1/browser/sign-ins";
export const testOrigin = "https://signin.ocw.test";
export const profilePassword = "yet-another-long-password";
export const aliasInput = () => ({
  kind: "personal" as const,
  alias: "Example company",
  origin: testOrigin,
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  username: randomUUID(),
  password: randomUUID(),
});
export async function saveProfile(
  client: TestClient,
  input: unknown = aliasInput(),
  password = profilePassword,
) {
  const body = CreateSignInProfile.parse(input);
  const proof = await privateProof(client, password, await signInCreateAction(body));
  const r = await client.request("POST", profilePath, body, proof);
  if (r.status !== 201 || typeof r.body?.id !== "string")
    throw new Error(`Profile not created (${r.status})`);
  return r.body.id as string;
}
export async function getProfiles(client: TestClient) {
  const r = await client.request("GET", profilePath);
  if (r.status !== 200) throw new Error(`Profile list unavailable (${r.status})`);
  return SignInProfiles.parse(r.body);
}
