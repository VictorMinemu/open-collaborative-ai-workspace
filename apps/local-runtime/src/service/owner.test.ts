import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ProtectedRelease, protectedRunningBuild } from "../maintenance/supervision.js";
import {
  DESKTOP_OWNS_RUNTIME,
  type OwnerDeps,
  RUNTIME_ALREADY_RUNS,
  runtimeIdle,
  runtimeOwnerConflict,
} from "./owner.js";

const HOME = "/home/alice/.ocw";

function deps(over: Partial<OwnerDeps> & { pidfile?: string | null; socket?: boolean } = {}) {
  const requests: Array<{ path: string; timeoutMs: number | undefined }> = [];
  const killed: number[] = [];
  const d: OwnerDeps = {
    serviceActive: false,
    readText: async (p) => (p === `${HOME}/desktop-daemon.pid` ? (over.pidfile ?? null) : null),
    controlRequest: async (path, _req, timeoutMs) => {
      requests.push({ path, timeoutMs });
      if (over.socket) return { ok: true, result: { host: "service", paired: true, sessions: [] } };
      throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
    },
    kill: (pid) => {
      killed.push(pid);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    },
    boot: () => ({ session: "this-start", at: Date.parse("2026-10-29T09:00:00.000Z") }),
    ...over,
  };
  return { d, requests, killed };
}

const pidfile = (pid: number) => JSON.stringify({ pid, startedAt: "2026-10-29T10:00:00.000Z" });

describe("protected service owner", () => {
  it("requires the authenticated writer, live lease and independently approved builds at both checks", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-owner-")));
    try {
      const home = join(root, "account");
      mkdirSync(join(home, "runtime"), { recursive: true });
      const installationId = randomUUID();
      function release(generation: number): ProtectedRelease {
        const dir = join(root, String(generation));
        mkdirSync(dir);
        const entry = join(dir, "ocw-runtime.mjs");
        const bytes = `immutable release ${generation}`;
        writeFileSync(entry, bytes, { mode: 0o400 });
        return {
          home,
          entry,
          installationId,
          generation,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          closureSha256: createHash("sha256").update(`closure ${generation}`).digest("hex"),
          verify: () => true,
        };
      }
      const running = release(1);
      const candidate = release(2);
      const checks = {
        running,
        candidate,
        matchesOwner: (proof: ProtectedRelease) => proof.sha256 === running.sha256,
        checkLease: () => true,
      };
      const { d, killed, requests } = deps({ socket: true, serviceActive: true, protectedOwner: checks });
      const valid = async (expected: boolean) => {
        expect((await runtimeOwnerConflict(home, d, "sessions")).kind === "none").toBe(expected);
        expect(await runtimeIdle(home, d)).toBe(expected);
      };
      await valid(true);
      const pointer = join(home, "runtime", "current");
      symlinkSync(root, pointer);
      writeFileSync(join(home, "runtime", "install.json"), JSON.stringify({ sha256: candidate.sha256 }));
      await valid(true);
      rmSync(pointer);
      symlinkSync(join(root, "2"), pointer);
      expect(await protectedRunningBuild(running, running.entry, home)).toEqual({ sha256: running.sha256 });
      expect(await protectedRunningBuild(running, candidate.entry, home)).toBeNull();
      expect(await protectedRunningBuild(candidate, join(pointer, "ocw-runtime.mjs"), home)).toBeNull();
      chmodSync(candidate.entry, 0o600);
      await valid(false);
      chmodSync(candidate.entry, 0o400);
      await valid(true);
      for (const change of [
        { checkLease: () => false },
        { matchesOwner: () => false },
        { running: { ...running, sha256: candidate.sha256 } },
        { running: { ...running, closureSha256: "unverified" } },
        { running: { ...running, verify: () => false } },
        { candidate: { ...candidate, installationId: randomUUID() } },
        { candidate: { ...candidate, generation: 1 } },
        { candidate: { ...candidate, verify: () => false } },
        { candidate: { ...candidate, entry: running.entry } },
        {
          candidate: {
            ...candidate,
            verify: () => {
              throw new Error("private detail");
            },
          },
        },
      ]) {
        d.protectedOwner = { ...checks, ...change };
        await valid(false);
      }
      d.protectedOwner = { ...checks, running: { ...running }, candidate: { ...candidate } };
      await valid(true);
      let live = true;
      d.protectedOwner = {
        ...checks,
        checkLease: () => {
          const before = live;
          live = false;
          return before;
        },
      };
      await valid(false);
      d.protectedOwner = checks;
      d.readText = async () => {
        throw new Error("private lookup detail");
      };
      expect((await runtimeOwnerConflict(home, d, "sessions")).kind).toBe("unknown");
      d.readText = async () => null;
      d.controlRequest = async () => ({ ok: true, result: { host: "service", paired: false, sessions: [] } });
      await valid(false);
      d.serviceActive = false;
      d.controlRequest = async () => {
        throw Object.assign(new Error(), { code: "ENOENT" });
      };
      await valid(false);
      expect(requests.length).toBeGreaterThan(0);
      expect(killed.length).toBe(0);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("runtimeOwnerConflict: one runtime per ~/.ocw (07.12, D-14, PD-15, RESEARCH Pitfall 6)", () => {
  it("will not replace a manager's active or indeterminate unit merely because the endpoint is missing", async () => {
    for (const serviceActive of [true, null]) {
      const { d } = deps({ serviceActive });
      expect((await runtimeOwnerConflict(HOME, d)).kind).toBe("unknown");
      expect(await runtimeIdle(HOME, d)).toBe(false);
    }
  });
  it.each(["EACCES", "ECONNREFUSED", "ELOCKED", "ETIMEDOUT", "ESTALE"])(
    "preserves an inconclusive %s for stopped and running units",
    async (code) => {
      for (const serviceActive of [false, true]) {
        const { d } = deps({
          serviceActive,
          controlRequest: async () => {
            throw Object.assign(new Error("private diagnostic"), { code });
          },
        });
        const conflict = await runtimeOwnerConflict(HOME, d);
        expect(conflict.kind).toBe("unknown");
        expect(JSON.stringify(conflict)).not.toContain("private diagnostic");
        expect(await runtimeIdle(HOME, d)).toBe(false);
      }
    },
  );

  it("requires a confirmed service status even while the manager reports an active unit", async () => {
    for (const result of [
      { host: "desktop", paired: true, sessions: [] },
      { host: null, paired: true, sessions: [] },
      { host: "service", paired: true },
      { host: "service", sessions: [] },
    ]) {
      const { d } = deps({ serviceActive: true, controlRequest: async () => ({ ok: true, result }) });
      expect((await runtimeOwnerConflict(HOME, d)).kind).not.toBe("none");
      expect(await runtimeIdle(HOME, d)).toBe(false);
    }
    const { d } = deps({
      serviceActive: true,
      controlRequest: async () => ({ ok: false, error: "unavailable" }),
    });
    expect((await runtimeOwnerConflict(HOME, d)).kind).toBe("unknown");
    expect(await runtimeIdle(HOME, d)).toBe(false);
  });
  it("is none with no socket and no pidfile, probing the socket with a 2 s limit", async () => {
    const { d, requests } = deps();
    expect(await runtimeOwnerConflict(HOME, d)).toEqual({ kind: "none" });
    expect(requests).toEqual([{ path: `${HOME}/runtime.sock`, timeoutMs: 2_000 }]);
  });

  it("is socket when a runtime answers and this service is not the active unit", async () => {
    const { d } = deps({ socket: true });
    expect(await runtimeOwnerConflict(HOME, d)).toEqual({ kind: "socket", message: RUNTIME_ALREADY_RUNS });
    expect(RUNTIME_ALREADY_RUNS).toBe(
      "a runtime already runs on this account (the desktop app or a hand-started `ocw-runtime run`); stop it, then re-run",
    );
  });

  it("is none when the answering runtime is this service, active", async () => {
    const { d } = deps({ socket: true, serviceActive: true });
    expect(await runtimeOwnerConflict(HOME, d)).toEqual({ kind: "none" });
  });

  it("is desktop when the desktop app's pidfile names a live process", async () => {
    const { d, killed } = deps({ pidfile: pidfile(4321), kill: () => undefined });
    expect(await runtimeOwnerConflict(HOME, d)).toEqual({ kind: "desktop", message: DESKTOP_OWNS_RUNTIME });
    expect(DESKTOP_OWNS_RUNTIME).toBe(
      "the desktop app supervises the runtime on this account; use the desktop app or the service, not both",
    );
    expect(killed).toEqual([]);
  });

  it("ignores a live process number written in another start of the system (ADR-0199)", async () => {
    const at = (record: object) => deps({ pidfile: JSON.stringify(record), kill: () => undefined }).d;
    const startedAt = "2026-10-29T10:00:00.000Z";
    for (const record of [
      { pid: 4321, startedAt, boot: "another-start" },
      { pid: 4321, startedAt: "2026-10-29T08:00:00.000Z" },
    ])
      expect(await runtimeOwnerConflict(HOME, at(record))).toEqual({ kind: "none" });
    expect((await runtimeOwnerConflict(HOME, at({ pid: 4321, startedAt, boot: "this-start" }))).kind).toBe(
      "desktop",
    );
  });

  it("is desktop even while the service is active (the desktop's own daemon)", async () => {
    const { d } = deps({ pidfile: pidfile(4321), kill: () => undefined, socket: true, serviceActive: true });
    expect((await runtimeOwnerConflict(HOME, d)).kind).toBe("desktop");
  });

  it("counts a process of another user (EPERM) as live", async () => {
    const { d } = deps({
      pidfile: pidfile(4321),
      kill: () => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      },
    });
    expect((await runtimeOwnerConflict(HOME, d)).kind).toBe("desktop");
  });

  it("ignores a stale pidfile (ESRCH) and an invalid one", async () => {
    const stale = deps({ pidfile: pidfile(4321) });
    expect(await runtimeOwnerConflict(HOME, stale.d)).toEqual({ kind: "none" });
    expect(stale.killed).toEqual([4321]);
    for (const text of [
      "not json",
      JSON.stringify({ pid: -1, startedAt: "x" }),
      JSON.stringify({ pid: "1" }),
    ]) {
      const bad = deps({ pidfile: text, kill: () => undefined });
      expect(await runtimeOwnerConflict(HOME, bad.d)).toEqual({ kind: "none" });
    }
  });

  it("treats a socket that answers not-ok as a runtime that answers", async () => {
    const { d } = deps({ controlRequest: async () => ({ ok: false, error: "invalid request" }) });
    expect((await runtimeOwnerConflict(HOME, d)).kind).toBe("socket");
  });
});
