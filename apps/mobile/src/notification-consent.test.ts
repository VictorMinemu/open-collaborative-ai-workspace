import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  type NativeBinding,
  NativeRegistration,
  NativeRotation,
  NativeStatusRequest,
} from "../../../packages/contracts/src/native-notices";
import { type Access, MobileError, type Request } from "./identity";
import {
  type DeviceNotifications,
  devicePermission,
  NotificationConsent,
  type Permission,
} from "./notification-consent";
import { SecureInstallation } from "./secure-installation";

const workspace = {
  platform: "ios",
  environment: "sandbox",
  appId: "dev.ocw.mobile.synthetic",
  origin: "https://127.0.0.1:6978",
} as const;
const signal = new AbortController().signal;
const path = "/me/native-notices";
function fixture() {
  const first: NativeBinding = {
    installationId: randomUUID(),
    generation: randomUUID(),
    revision: 1,
    proof: "A".repeat(43),
    retireProof: "B".repeat(43),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const second = { ...first, revision: 2, proof: "C".repeat(43), retireProof: "D".repeat(43) };
  let saved: string | null = null;
  const marker = randomUUID();
  const retire = vi.fn(async () => {});
  const installation = new SecureInstallation(
    workspace,
    {
      generation: async () => marker,
      get: async () => saved,
      set: async (_, v) => {
        saved = v;
      },
      clear: async () => {
        saved = null;
      },
    },
    retire,
  );
  const state = {
    permission: "ask" as Permission,
    onRequest: "granted" as Permission,
    token: "a".repeat(64) as string | null,
    available: true,
    corrupt: false,
    stale: false,
    lose: false,
  };
  const ask = vi.fn(async () => {
    state.permission = state.onRequest;
    return state.permission;
  });
  const token = vi.fn(async () => state.token);
  const device: DeviceNotifications = { permission: async () => state.permission, request: ask, token };
  const send = vi.fn<Request>(async (method, route, input) => {
    if (route === path && method === "GET")
      return { ios: state.available ? "sandbox" : "production", android: null };
    if (method !== "POST") throw new MobileError("invalid");
    if (route === path + "/register") {
      NativeRegistration.parse(input);
      if (state.lose) state.permission = "denied";
      return first;
    }
    if (route === path + "/rotate") {
      const binding = NativeRotation.parse(input);
      if (binding.proof !== first.proof) throw new MobileError("missing");
      return second;
    }
    if (route === path + "/status") {
      const { installationId, generation, revision } = NativeStatusRequest.parse(input);
      if (state.stale) throw new MobileError("missing");
      return {
        installationId,
        generation,
        revision: state.corrupt ? revision + 1 : revision,
        active: true,
        expiresAt: first.expiresAt,
      };
    }
    throw new MobileError("invalid");
  });
  const access: Access = {
    expiresAt: Date.now() + 60000,
    owner: { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() },
    request: send,
  };
  const use = new NotificationConsent(workspace, device, installation);
  return { use, access, installation, state, ask, token, send, first, second, retire, saved: () => saved };
}

it("asks only after Enable and current capabilities, then requires an authenticated status matching this installation", async () => {
  const f = fixture();
  expect(await f.use.refresh(f.access, signal)).toBe("off");
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.token).not.toHaveBeenCalled();
  f.state.available = false;
  expect(await f.use.enable(f.access, signal)).toBe("unconfigured");
  expect(f.ask).not.toHaveBeenCalled();
  f.state.available = true;
  expect(await f.use.enable(f.access, signal)).toBe("on");
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.send.mock.calls.at(-1)?.slice(0, 2)).toEqual(["POST", path + "/status"]);
  expect(f.saved()).not.toContain(f.state.token);
  expect(await f.use.refresh(f.access, signal)).toBe("on");
  expect(f.send.mock.calls.filter(([, route]) => route === path + "/register")).toHaveLength(1);
  expect(f.send.mock.calls.filter(([, route]) => route === path + "/rotate")).toHaveLength(0);
});
it("leaves foreground refresh available upon refusal, no token, a mismatched token or an unsupported platform", async () => {
  for (const denied of ["denied", "unsupported", "missing-token", "invalid-token"]) {
    const f = fixture();
    if (denied === "denied") f.state.onRequest = "denied";
    if (denied === "unsupported") f.state.permission = "unsupported";
    if (denied === "missing-token") f.state.token = null;
    if (denied === "invalid-token") f.state.token = "ExponentPushToken[untrusted]";
    expect(await f.use.enable(f.access, signal)).toBe(denied === "invalid-token" ? "missing-token" : denied);
    expect(f.saved()).toBeNull();
    expect(f.send.mock.calls.filter(([m]) => m === "POST")).toHaveLength(0);
  }
});
it("rotates the OS token under the original operational proof and immediately retires on foreground permission loss", async () => {
  const f = fixture();
  await f.use.enable(f.access, signal);
  f.state.token = "b".repeat(64);
  expect(await f.use.refresh(f.access, signal)).toBe("on");
  expect(f.send.mock.calls.find(([, route]) => route === path + "/rotate")?.[2]).toMatchObject({
    token: f.state.token,
    proof: f.first.proof,
    revision: 1,
  });
  expect(await f.installation.current(signal)).toEqual(f.second);
  f.state.permission = "denied";
  await f.use.beforeResume(signal);
  expect(f.retire).toHaveBeenCalledOnce();
  expect(f.retire.mock.calls[0]).toMatchObject([
    { revision: 2, retireProof: f.second.retireProof },
    expect.any(AbortSignal),
  ]);
  expect(f.saved()).toBeNull();
  expect(await f.use.refresh(f.access, signal)).toBe("denied");
  expect(f.ask).toHaveBeenCalledOnce();
});
it("checks capability, OS consent and server identity again before showing Enabled", async () => {
  for (const field of ["corrupt", "stale", "lose"] as const) {
    const f = fixture();
    f.state[field] = true;
    expect(await f.use.enable(f.access, signal)).toBe(field === "lose" ? "denied" : "reconnect");
    expect(f.retire).toHaveBeenCalledOnce();
    expect(f.saved()).toBeNull();
  }
});
it("persists only a bounded retirement after an offline opt-out, reconciles before the next login, and never re-enables implicitly", async () => {
  const f = fixture();
  await f.use.enable(f.access, signal);
  f.retire.mockRejectedValueOnce(new MobileError("offline"));
  expect(await f.use.disable()).toBe("reconnect");
  expect(f.saved()).toContain(f.first.retireProof);
  expect(f.saved()).not.toContain(f.first.proof);
  await f.use.beforeLogin(signal);
  expect(f.retire).toHaveBeenCalledTimes(2);
  expect(f.saved()).toBeNull();
  expect(await f.use.refresh(f.access, signal)).toBe("off");
});
it("makes permission requests exclusive, and cannot register if logout wins before the prompt resolves", async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>(),
    choice = Promise.withResolvers<Permission>();
  f.ask.mockImplementationOnce(async () => {
    started.resolve();
    return choice.promise;
  });
  const enabling = f.use.enable(f.access, signal);
  await started.promise;
  expect(await f.use.enable(f.access, signal)).toBe("busy");
  await f.use.retire();
  choice.resolve("granted");
  await expect(enabling).rejects.toMatchObject({ code: "cancelled" });
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.token).not.toHaveBeenCalled();
  expect(f.send.mock.calls.some(([m]) => m === "POST")).toBe(false);
});

it("requires an explicit OS grant and an alert-capable authorization, even if the platform response is incomplete", () => {
  expect(devicePermission({ granted: true, canAskAgain: false }, true)).toBe("granted");
  expect(devicePermission({ granted: true, canAskAgain: true }, false)).toBe("denied");
  expect(devicePermission({ granted: false, canAskAgain: true }, false)).toBe("ask");
  for (const status of [
    null,
    {},
    { granted: "yes" },
    { granted: 1, canAskAgain: true },
    { granted: false, canAskAgain: "yes" },
    { granted: false, canAskAgain: false },
  ]) {
    expect(devicePermission(status, true)).toBe("denied");
  }
});
