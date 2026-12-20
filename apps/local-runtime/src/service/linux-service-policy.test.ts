// Synthetic kernel observations test the decision logic only. The launcher
// reads its own kernel evidence and has no fixture or override input.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  allowedServiceOperation,
  approvedPeer,
  closureDigest,
  commandForUnit,
  inspectLinuxServiceLaunch,
  linuxDomains,
  type ProcessEvidence,
  parseLinuxQualification,
  validateReleaseMount,
} from "./linux-service-policy.js";

const context = {
  manager: "systemd-system",
  account: "jobs",
  uid: 801,
  reference: randomUUID(),
  origin: "https://workspace.example.test",
  clientId: "ocw-runtime",
} as const;
const digest = "1".repeat(64);
const profile = {
  version: 1,
  context,
  installationId: randomUUID(),
  scope: "a".repeat(64),
  generation: 2,
  closureSha256: digest,
  sha256: "b".repeat(64),
  policySha256: "c".repeat(64),
  libraries: [{ path: "/usr/lib/libc.so.6", sha256: "d".repeat(64) }],
} as const;
const root = `/opt/ocw-runtime/releases/${digest}`;
const entry = `${root}/ocw-runtime.mjs`;
const command = ["run"];
function observation(role: "supervisor" | "client"): ProcessEvidence {
  const supervisor = role === "supervisor";
  const exe = root + (supervisor ? "/supervisor-node" : "/node");
  return {
    pid: supervisor ? 800 : 801,
    ppid: supervisor ? 1 : 800,
    start: supervisor ? "732" : "781",
    domain: linuxDomains[role],
    uid: context.uid,
    unit: "ocw-runtime.service",
    exe,
    cwd: root,
    argv: [exe, "--no-global-search-paths", entry, ...command],
    enforcing: true,
    policySha256: profile.policySha256,
    scope: profile.scope,
  };
}
describe("approved Linux release", () => {
  it("requires a named system profile and a fixed interpreter closure", () => {
    expect(parseLinuxQualification(profile)).toEqual(profile);
    for (const changed of [
      { ...profile, generation: 0 },
      { ...profile, overrides: true },
      { ...profile, policySha256: null },
      { ...profile, context: { ...context, uid: 0 } },
      { ...profile, context: { ...context, manager: "systemd-user" } },
      { ...profile, context: { ...context, clientId: "ocw-desktop" } },
      { ...profile, libraries: [...profile.libraries, ...profile.libraries] },
      { ...profile, libraries: [{ ...profile.libraries[0], path: "/usr/lib/../../home/jobs/override.so" }] },
    ])
      expect(() => parseLinuxQualification(changed)).toThrow();
  });
  it("binds actual entry, owner, installation, process lifetime, unit and enforcing domains", () => {
    const release = parseLinuxQualification(profile);
    const supervisor = observation("supervisor"),
      client = observation("client");
    expect(approvedPeer(release, supervisor, command, "supervisor", 1)).toBe(true);
    expect(approvedPeer(release, client, command, "client", 800)).toBe(true);
    for (const change of [
      { ppid: 1 },
      { domain: linuxDomains.supervisor },
      { domain: linuxDomains.coding },
      { domain: "unconfined" },
      { uid: 802 },
      { enforcing: false },
      { policySha256: "0".repeat(64) },
      { scope: "2".repeat(64) },
      { argv: [client.exe, "--require", "./other", entry, "run"] },
      { argv: [...client.argv, "--other"] },
      { cwd: "/home/jobs" },
      { exe: "/home/jobs/node" },
      { unit: "ocw-runtime-setup.service" },
      { start: "" },
      { pid: 0 },
    ])
      expect(approvedPeer(release, { ...client, ...change }, command, "client", 800)).toBe(false);
    expect(approvedPeer({ ...release, closureSha256: "4".repeat(64) }, client, command, "client", 800)).toBe(
      false,
    );
    expect(approvedPeer(release, client, command, "client", 800, { pid: client.pid, start: "780" })).toBe(
      false,
    );
    expect(approvedPeer(release, client, command, "client", 800, { pid: 799, start: client.start })).toBe(
      false,
    );
  });
  it("requires a whole read-only immutable filesystem and refuses nested or overlaid code", () => {
    const mount = `90 20 7:3 / ${root} ro,nosuid,nodev,relatime - erofs /dev/loop3 ro`;
    expect(validateReleaseMount(mount, root)).toBe("90");
    for (const line of [
      mount.replace(" ro,", " rw,"),
      mount.replace("erofs", "ext4"),
      mount.replace(" / ", " /branch "),
      mount.replace("nodev,", ""),
      mount.replace("nosuid,", ""),
      mount.replace(/ro$/, "rw"),
      mount.replace(" ro,", " ro,noexec,"),
      `${mount}\n${mount}`,
      `${mount}\n${mount.replace(root, `${root}/node_modules`)}`,
      "",
    ])
      expect(() => validateReleaseMount(line, root)).toThrow();
  });
  it("measures every path, mode and digest, including non-entry dependencies", () => {
    const files = [
      { path: "node", mode: 365, sha256: digest },
      { path: "node_modules/x/main.mjs", mode: 292, sha256: "b".repeat(64) },
    ];
    const first = closureDigest(files);
    expect(closureDigest(files.slice().reverse())).toBe(first);
    for (const e of [{ mode: 365 }, { path: "node_modules/y/main.mjs" }, { sha256: "9".repeat(64) }])
      expect(closureDigest([files[0]!, { ...files[1]!, ...e }])).not.toBe(first);
    expect(() => closureDigest([...files, ...files])).toThrow();
    expect(() => closureDigest([{ ...files[0]!, path: "../node" }])).toThrow();
    expect(() => closureDigest([{ ...files[0]!, mode: 0o755 }])).toThrow();
  });
  it("ordinary execution cannot select protected registration", () => {
    expect(inspectLinuxServiceLaunch(["run"])).toBeNull();
    expect(inspectLinuxServiceLaunch(["--protected"])).toBeNull();
  });
});
describe("one manager command", () => {
  it("binds the authorized operation to the unit and workspace", () => {
    expect(commandForUnit("ocw-runtime.service", ["run"], context)).toBe("run");
    expect(
      commandForUnit(
        "ocw-runtime-setup.service",
        ["setup", "--server", context.origin, "--service", "system", "--user-name", context.account, "--yes"],
        context,
      ),
    ).toBe("setup");
    expect(
      commandForUnit(
        "ocw-runtime-rotate.service",
        ["enroll", "--server", context.origin, "--rotate-key"],
        context,
      ),
    ).toBe("rotate");
    expect(commandForUnit("ocw-runtime-inspect.service", ["service", "status", "--system"], context)).toBe(
      "inspect",
    );
    for (const argv of [
      [],
      ["run"],
      ["setup", "--server", "https://another.example.test", "--service", "system", "--yes"],
      ["setup", "--server", context.origin, "--service", "user", "--yes"],
      ["enroll", "--code", "example"],
    ])
      expect(() => commandForUnit("ocw-runtime-setup.service", argv, context)).toThrow();
    expect(() => commandForUnit("unknown.service", ["run"], context)).toThrow();
  });
  it("keeps provisioning, enrollment, rotation, live identity and control separate", () => {
    expect(allowedServiceOperation("provision", "bootstrap")).toBe(true);
    expect(allowedServiceOperation("run", "bootstrap")).toBe(false);
    expect(allowedServiceOperation("run", "signExchange")).toBe(true);
    expect(allowedServiceOperation("run", "signSocket")).toBe(true);
    expect(allowedServiceOperation("run", "signEnrollment")).toBe(false);
    expect(allowedServiceOperation("run", "signRotation")).toBe(false);
    expect(allowedServiceOperation("setup", "signEnrollment")).toBe(true);
    expect(allowedServiceOperation("rotate", "signRotation")).toBe(true);
    expect(allowedServiceOperation("rotate", "signRecovery")).toBe(false);
    expect(allowedServiceOperation("recover", "signRecovery")).toBe(true);
    expect(allowedServiceOperation("doctor", "signExchange")).toBe(false);
    expect(allowedServiceOperation("status", "readControl")).toBe(true);
    expect(allowedServiceOperation("run", "replaceControl")).toBe(true);
    for (const c of [
      "provision",
      "inspect",
      "doctor",
      "rotate",
      "setup",
      "status",
      "enroll",
      "recover",
      "install",
    ] as const)
      expect(allowedServiceOperation(c, "replaceControl")).toBe(false);
  });
});
