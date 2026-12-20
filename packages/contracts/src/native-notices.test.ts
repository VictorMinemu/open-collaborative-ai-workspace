import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  NativeBinding,
  NativeRegistration,
  NativeRetirement,
  NativeRotation,
  NativeStatusRequest,
} from "./native-notices";

const phone = {
  platform: "ios",
  environment: "sandbox",
  appId: "dev.ocw.mobile.synthetic",
  token: "f9".repeat(32),
  consent: { version: 1, permission: "granted" },
};
const identity = { installationId: randomUUID(), generation: randomUUID(), revision: 1 };
const proof = "a".repeat(43),
  retireProof = "b".repeat(43);
it("accepts only explicit granted, versioned device consent and the intended deployment", () => {
  expect(NativeRegistration.parse(phone)).toEqual(phone);
  const android = { ...phone, platform: "android", token: "fixture:" + "b".repeat(128) };
  expect(NativeRegistration.parse(android)).toEqual(android);
  expect(
    NativeRegistration.safeParse({ ...phone, appId: "dev.ocw.mobile", environment: "production" }).success,
  ).toBe(true);
  for (const bad of [
    { token: android.token },
    { token: "" },
    { token: "ff".repeat(4096) },
    { token: " https://invalid.test" },
    { platform: "web" },
    { environment: "production" },
    { appId: "dev.ocw.desktop" },
    { generation: randomUUID() },
    { consent: true },
    { consent: { permission: "denied", version: 1 } },
    { consent: { permission: "granted", version: 0 } },
    { consent: { permission: "granted", version: 1, expiresAt: new Date().toISOString() } },
    { userId: randomUUID() },
  ])
    expect(NativeRegistration.safeParse({ ...phone, ...bad }).success).toBe(false);
  expect(
    NativeRegistration.safeParse({ ...android, token: "ExponentPushToken[" + android.token + "]" }).success,
  ).toBe(false);
});
it("separates authenticated rotation and status from the one-way retirement envelope", () => {
  const handle = { ...identity, proof };
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  expect(NativeStatusRequest.parse(handle)).toEqual(handle);
  expect(NativeRotation.parse({ ...handle, ...phone })).toEqual({ ...handle, ...phone });
  expect(NativeRetirement.parse({ ...identity, retireProof })).toEqual({ ...identity, retireProof });
  expect(NativeRetirement.safeParse(handle).success).toBe(false);
  expect(NativeStatusRequest.safeParse({ ...identity, retireProof }).success).toBe(false);
  const issued = { ...handle, retireProof, expiresAt };
  expect(NativeBinding.parse(issued)).toEqual(issued);
  for (const invalid of [
    { token: phone.token },
    { generation: "local" },
    { revision: 0 },
    { proof: retireProof },
    { expiresAt: "later" },
    { secretId: randomUUID() },
  ])
    expect(NativeBinding.safeParse({ ...issued, ...invalid }).success).toBe(false);
});
