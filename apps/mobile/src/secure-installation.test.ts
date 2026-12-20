import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { type NativeBinding, NativeRetirement } from "../../../packages/contracts/src/native-notices";
import { MobileError } from "./identity";
import { type PrivateStorage, SecureInstallation } from "./secure-installation";

function binding(): NativeBinding {
  return {
    installationId: randomUUID(),
    generation: randomUUID(),
    revision: 1,
    proof: "x".repeat(43),
    retireProof: "y".repeat(43),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
}
const scope = {
  origin: "https://work.example.test",
  environment: "production",
  platform: "ios",
  appId: "dev.ocw.mobile",
} as const;
const signal = new AbortController().signal;
function fixture() {
  const records = new Map<string, string>();
  let generation = randomUUID();
  const storage: PrivateStorage = {
    generation: async () => generation,
    get: async (k) => records.get(k) ?? null,
    set: async (k, v) => {
      records.set(k, v);
    },
    clear: async (k) => {
      records.delete(k);
    },
  };
  const retire = vi.fn(async (_: NativeRetirement, _s: AbortSignal) => {});
  const devices = new SecureInstallation(scope, storage, retire);
  const first = binding();
  return {
    devices,
    records,
    retire,
    storage,
    first,
    save: () => devices.update(signal, async () => first),
    reinstall: () => {
      generation = randomUUID();
    },
  };
}
it("scopes a binding to one app and origin, then retires orphaned keychain state before reuse", async () => {
  const f = fixture();
  await f.save();
  expect(await f.devices.current(signal)).toEqual(f.first);
  const other = new SecureInstallation(
    { ...scope, origin: "https://another.example.test" },
    f.storage,
    f.retire,
  );
  expect(await other.current(signal)).toBeNull();
  f.reinstall();
  expect(await f.devices.current(signal)).toBeNull();
  expect(f.retire).toHaveBeenCalledOnce();
  expect(f.records.size).toBe(0);
});
it("keeps only a time-limited retirement after offline opt-out and fences login until recovery", async () => {
  const { devices, save, retire, records, first } = fixture();
  await save();
  retire.mockRejectedValue(new MobileError("offline"));
  await expect(devices.retire()).rejects.toThrow();
  expect([...records.values()].join("")).not.toContain(first.proof);
  expect([...records.values()].join("")).toContain(first.retireProof);
  await expect(devices.beforeLogin(signal)).rejects.toThrow();
  expect(NativeRetirement.safeParse(retire.mock.calls[0]?.[0]).success).toBe(true);
  retire.mockResolvedValue(undefined);
  await devices.beforeLogin(signal);
  expect(records.size).toBe(0);
});
it("retires late token rotation instead of restoring a signed-out installation", async () => {
  const { devices, retire, records, first } = fixture();
  const started = Promise.withResolvers<void>(),
    delayed = Promise.withResolvers<NativeBinding>();
  const result = devices.update(signal, async () => {
    started.resolve();
    return delayed.promise;
  });
  await started.promise;
  const stop = devices.retire();
  delayed.resolve(first);
  await expect(result).rejects.toThrow();
  await stop;
  expect(retire).toHaveBeenCalledOnce();
  expect(records.size).toBe(0);
});
it("rejects malformed and expired values and never extends a stored revoke-only deadline", async () => {
  const f = fixture();
  const stale = { ...f.first, expiresAt: new Date(Date.now() - 10).toISOString() };
  await expect(f.devices.update(signal, async () => stale)).rejects.toThrow();
  await f.save();
  const key = [...f.records.keys()][0]!;
  f.records.set(key, "invalid json");
  await expect(f.devices.current(signal)).rejects.toThrow();
  expect(f.records.size).toBe(0);
  await f.save();
  f.retire.mockRejectedValue(new MobileError("offline"));
  await expect(f.devices.retire()).rejects.toThrow();
  const content = f.records.get(key);
  await expect(f.devices.retire()).rejects.toThrow();
  expect(f.records.get(key)).toEqual(content);
  vi.useFakeTimers();
  try {
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
    await f.devices.beforeLogin(signal);
    expect(f.records.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it("retires the issued proof on storage failure without caching the binding elsewhere", async () => {
  const f = fixture();
  f.storage.set = async () => {
    throw Error("secure storage unavailable");
  };
  await expect(f.save()).rejects.toThrow();
  expect(f.retire).toHaveBeenCalledOnce();
  expect(f.records.size).toBe(0);
});

it("reconciles an issued proof when the install generation becomes unreadable during registration", async () => {
  const { storage, devices, first, records, retire } = fixture();
  const request = {
    installationId: first.installationId,
    generation: first.generation,
    revision: first.revision,
    retireProof: first.retireProof,
  };
  retire.mockRejectedValueOnce(new MobileError("offline"));
  await expect(
    devices.update(signal, async () => {
      storage.generation = async () => {
        throw new Error("installation directory unavailable");
      };
      return first;
    }),
  ).rejects.toThrow();
  expect(retire).toHaveBeenCalledOnce();
  expect(retire.mock.calls[0]?.[0]).toEqual(request);
  const [stored] = records.values();
  expect(JSON.parse(stored!)).toMatchObject({ kind: "retiring", request });
  expect(stored).not.toContain(first.proof);
  await devices.beforeLogin(signal);
  expect(retire).toHaveBeenCalledTimes(2);
  expect(retire.mock.calls[1]?.[0]).toEqual(request);
  expect(records.size).toBe(0);
});

it("never writes an active proof if the app loses focus during the second generation read", async () => {
  const { storage, devices, first, records, retire } = fixture();
  const cancel = new AbortController();
  const write = vi.spyOn(storage, "set");
  const generation = storage.generation;
  await expect(
    devices.update(cancel.signal, async () => {
      storage.generation = async () => {
        cancel.abort();
        return generation();
      };
      return first;
    }),
  ).rejects.toThrow();
  expect(write.mock.calls.map(([, value]) => JSON.parse(value).kind)).toEqual(["retiring"]);
  expect(retire).toHaveBeenCalledOnce();
  expect(retire.mock.calls[0]?.[1].aborted).toBe(false);
  expect(records.size).toBe(0);
});

it("still retires a new server grant when neither writing nor clearing the protected store works", async () => {
  const { storage, save, first, retire } = fixture();
  const unavailable = async () => {
    throw new Error("store locked");
  };
  storage.set = unavailable;
  storage.clear = unavailable;
  await expect(save()).rejects.toThrow();
  expect(retire).toHaveBeenCalledOnce();
  expect(retire.mock.calls[0]?.[0]).toEqual({
    installationId: first.installationId,
    generation: first.generation,
    revision: first.revision,
    retireProof: first.retireProof,
  });
});
