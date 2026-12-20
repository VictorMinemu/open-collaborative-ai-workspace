import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provisionServiceControl, rotateServiceControl, serviceControlAuthority } from "./control-secret.js";
import { controlRequest, controlSocketPath } from "./control-socket.js";
import { Daemon } from "./daemon.js";
import { serviceHostProfile } from "./device-key-store.js";
import { createDoctorDeps } from "./doctor.js";
import { silentLogger } from "./logger.js";
import { defaultServiceDeps } from "./service/index.js";
import { runtimeIdle } from "./service/owner.js";
import { defaultSetupDeps } from "./setup.js";
import { reserveInstallation } from "./singleton.js";
import { testControlHost } from "./testing-control.js";

const host = testControlHost();
host.install();

let home: string;
const daemons: Daemon[] = [];
beforeEach(() => {
  host.lock(false);
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-host-")));
});
afterEach(async () => {
  for (const daemon of daemons.splice(0).reverse()) await daemon.stop();
  rmSync(home, { recursive: true, force: true });
});
async function open(listen = true) {
  const daemon = await Daemon.create({
    home,
    env: { OCW_RUNTIME_HOST: "service", CODEX_HOME: join(home, "codex") },
    runtimes: [],
    logger: silentLogger,
    projects: { gitVersion: async () => null },
    ...(listen ? {} : { controlSocket: false }),
  });
  daemons.push(daemon);
  return daemon;
}

describe("service management authority", () => {
  it("uses the same authenticated service status in setup, doctor and the owner check", async () => {
    const setup = defaultSetupDeps(home);
    const doctor = createDoctorDeps(
      home,
      {
        service: async () => {
          throw new Error("service manager not expected");
        },
        serviceEnv: async () => {
          throw new Error("environment not expected");
        },
      },
      {},
    );
    const service = defaultServiceDeps(home);
    try {
      await expect(setup.daemonStatus()).resolves.toBeNull();
      await expect(doctor.controlStatus()).resolves.toBeNull();
      const daemon = await open();
      await daemon.start();
      await expect(setup.daemonStatus()).resolves.toEqual({ paired: false, sessions: 0 });
      await expect(doctor.controlStatus()).resolves.toMatchObject({ paired: false, sessions: [] });
      expect(await runtimeIdle(home, service)).toBe(true);
      const status = vi.spyOn(daemon, "status");
      try {
        for (const report of [
          { host: "desktop", paired: false, connected: false, sessions: [] },
          { host: "service", paired: false, connected: false },
        ]) {
          status.mockResolvedValue(report);
          await expect(setup.daemonStatus()).rejects.toThrow();
          await expect(doctor.controlStatus()).rejects.toThrow();
          expect(await runtimeIdle(home, service)).toBe(false);
        }
      } finally {
        status.mockRestore();
      }
      host.lock(true);
      await expect(setup.daemonStatus()).rejects.toThrow();
      await expect(doctor.controlStatus()).rejects.toThrow();
      expect(await runtimeIdle(home, service)).toBe(false);
    } finally {
      host.lock(false);
      setup.close?.();
    }
  });
  it("includes the protected read in the caller's deadline and never starts a late command", async () => {
    const daemon = await open();
    await daemon.start();
    const original = host.provider.readControl;
    const requested = vi.spyOn(daemon, "status");
    host.provider.readControl = async (scope) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      return original(scope);
    };
    try {
      await expect(controlRequest(controlSocketPath(home), { cmd: "status" }, 40)).rejects.toThrow(
        "runtime did not answer",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      expect(requested).not.toHaveBeenCalled();
    } finally {
      host.provider.readControl = original;
      requested.mockRestore();
    }
  });
  it("reopens a service status across restart without creating a credential on a probe", async () => {
    const before = host.count();
    await expect(serviceControlAuthority(home)).rejects.toThrow("Protected runtime control unavailable");
    expect(host.count()).toBe(before);
    const path = controlSocketPath(home);
    const daemon = await open();
    await daemon.start();
    const status = () => controlRequest(path, { cmd: "status" });
    await expect(status()).resolves.toMatchObject({
      ok: true,
      result: { paired: false, host: "service", sessions: [] },
    });
    const authority = await serviceControlAuthority(home);
    const installation = authority.control()?.installationId;
    host.lock(true);
    await expect(status()).rejects.toThrow("Protected runtime control unavailable");
    expect(authority.control()).toBeNull();
    host.lock(false);
    await daemon.stop();
    const reopened = await open();
    await reopened.start();
    await expect(status()).resolves.toMatchObject({ ok: true, result: { sessions: [] } });
    expect((await serviceControlAuthority(home)).control()?.installationId).toEqual(installation);
    expect(host.count()).toBe(before + 1);
  });
  it("keeps a public installation reference independent of its protected record and host", async () => {
    const daemon = await open();
    await daemon.start();
    const installed = await serviceControlAuthority(home);
    const reference = installed.control()?.installationId;
    expect(reference).toBeDefined();
    const other = realpathSync(mkdtempSync(join(tmpdir(), "ocw-other-")));
    const written = host.count();
    const current = host.provider.attest;
    try {
      writeFileSync(join(other, "runtime.json"), JSON.stringify({ installationId: reference }), {
        mode: 0o600,
      });
      await expect(serviceControlAuthority(other)).rejects.toThrow("Protected runtime control unavailable");
      const attested = serviceHostProfile(await current());
      host.provider.attest = async () => ({ ...attested, account: `${attested.account}-other` });
      await expect(serviceControlAuthority(home)).rejects.toThrow("Protected runtime control unavailable");
      expect(host.count()).toBe(written);
    } finally {
      host.provider.attest = current;
      rmSync(other, { recursive: true, force: true });
    }
    await expect(controlRequest(controlSocketPath(home), { cmd: "status" })).resolves.toMatchObject({
      ok: true,
    });
  });
  it("replaces one protected generation and retires its existing handles", async () => {
    const lease = await reserveInstallation(home);
    try {
      const created = await provisionServiceControl(lease);
      const prior = await serviceControlAuthority(home);
      const original = prior.control();
      expect(original?.generation).toBe(1);
      const rotated = await rotateServiceControl(lease);
      expect(rotated.control()?.generation).toBe(2);
      expect(rotated.control()?.installationId).toBe(original?.installationId);
      expect(rotated.control()?.token === original?.token).toBe(false);
      expect(created.control()).toBeNull();
      expect(prior.control()).toBeNull();
      expect((await serviceControlAuthority(home)).control()?.generation).toBe(2);
    } finally {
      await lease.close();
    }
  });
  it("reports an unavailable host store before opening the listener", async () => {
    host.lock(true);
    await expect(open()).rejects.toThrow("Protected runtime control unavailable");
    const standalone = await open(false);
    await standalone.stop();
  });
  it("reserves the private installation during direct construction, even before start", async () => {
    const first = await open(false);
    const marker = join(home, "sentinel");
    writeFileSync(marker, "intact", { mode: 0o600 });
    await expect(open(false)).rejects.toThrow("runtime control unavailable");
    expect(readFileSync(marker, "utf8")).toBe("intact");
    await first.stop();
    const next = await open(false);
    await next.start();
  });
});
