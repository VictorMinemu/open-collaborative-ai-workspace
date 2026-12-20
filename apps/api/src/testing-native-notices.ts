import { randomBytes } from "node:crypto";
import { NativeBinding, type NativeRegistration } from "@ocw/contracts";
import { TestClient } from "./testing";
import { ok } from "./testing-sandbox";

export const installationPath = "/api/v1/me/native-notices";
export const retirementPath = "/api/v1/native-notices/retire";
export const testDevice = () =>
  ({
    platform: "ios",
    appId: "dev.ocw.mobile.synthetic",
    environment: "sandbox",
    token: randomBytes(32).toString("hex"),
    consent: { version: 1, permission: "granted" },
  }) as const;
export async function mobileUser(url: string, name = "sam", password = "another-long-password") {
  const client = new TestClient(url);
  const login = await client.request(
    "POST",
    "/api/auth/sign-in/email",
    { email: name + "@example.test", password },
    { headers: { "x-ocw-client": "mobile" } },
  );
  if (login.status !== 200) throw new Error("Synthetic mobile session unavailable");
  return client;
}
export function installationHandle(b: NativeBinding) {
  return { installationId: b.installationId, generation: b.generation, revision: b.revision, proof: b.proof };
}
export function retirementHandle(b: NativeBinding) {
  return {
    installationId: b.installationId,
    generation: b.generation,
    revision: b.revision,
    retireProof: b.retireProof,
  };
}
export async function registerInstallation(client: TestClient, device: NativeRegistration = testDevice()) {
  return NativeBinding.parse(await ok(client.request("POST", installationPath + "/register", device), 201));
}
