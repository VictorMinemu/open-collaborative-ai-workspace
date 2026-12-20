import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const source = new URL("../../scripts/native-observer.mjs", import.meta.url);
const script = fileURLToPath(source);
async function observer() {
  return (await import(source.href)) as {
    observeDevelopment: (scenario: string, observations: unknown) => Promise<Record<string, unknown>>;
    observeInstalled: (scenario: string, observations?: unknown) => Promise<unknown>;
    pinObservationInputs: (roots: unknown, installed?: string[]) => () => void;
  };
}

it("requires two distinct and stable sets of artifacts outside the installed application", async () => {
  const { pinObservationInputs } = await observer();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-sources-")));
  try {
    function directory(name: string) {
      const child = join(root, name);
      mkdirSync(child);
      return child;
    }
    const predecessor = { release: directory("previous"), dist: directory("previous-dist") };
    const successor = { release: directory("next"), dist: directory("next-dist") };
    const installed = directory("installed");
    const roots = { predecessor, successor };
    const pinned = pinObservationInputs(roots, [installed]);
    expect(pinned).not.toThrow();
    for (const release of [predecessor.dist, predecessor.release, root, installed]) {
      expect(() =>
        pinObservationInputs({ predecessor, successor: { ...successor, release } }, [installed]),
      ).toThrow("observation");
    }
    expect(() => pinObservationInputs(roots, [root])).toThrow("observation");
    renameSync(successor.dist, join(root, "retired"));
    mkdirSync(successor.dist);
    expect(pinned).toThrow("observation");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function cases() {
  const common = { run: "1".repeat(64), episode: "2".repeat(64) };
  const image = { executable: "a".repeat(64), archive: "b".repeat(64) };
  const desktop = {
    ...common,
    ...image,
    process: 100,
    endpointOwner: 101,
    daemons: 1,
    roles: ["onboarding", "offline", "login", "main", "quick", "chat", "file"],
    mode: "ordinary",
    launch: "os",
    inspected: false,
    elapsedMs: 728,
  };
  const outcomes = { ...common, accepted: 1, failures: 0, activeWriters: 1, elapsedMs: 320 };
  return {
    inspect: vi.fn(async () => image),
    native: vi.fn(async () => desktop),
    api: vi.fn(async () => outcomes),
    desktop,
    outcomes,
  };
}

it("requires both independent measurements and strips identifiers from development observations", async () => {
  const { observeDevelopment } = await observer();
  const { native, api, inspect } = cases();
  const result = await observeDevelopment("window-hardening", { native, api, inspect });
  expect(result).toEqual({
    kind: "instrumented-development",
    scenario: "window-hardening",
    windows: 7,
    accepted: 1,
    daemons: 1,
    elapsedMs: 728,
  });
  expect(native).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledOnce();
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("keeps unsigned and synthetic evidence out of the installed path", async () => {
  const { observeInstalled } = await observer();
  const { inspect, native, api } = cases();
  await expect(observeInstalled("window-hardening", { inspect, native, api })).rejects.toThrow("observation");
  expect(native).not.toHaveBeenCalled();
  expect(api).not.toHaveBeenCalled();
});

it("refuses an incomplete observation, a second process owner or a mismatched result", async () => {
  const { observeDevelopment } = await observer();
  const { native, api, inspect, desktop, outcomes } = cases();
  for (const changed of [
    { inspected: true },
    { mode: "instrumented" },
    { launch: "harness" },
    { elapsedMs: -1 },
    { daemons: 2 },
    { roles: ["main"] },
    { endpointOwner: 0 },
    { archive: "e".repeat(64) },
    { executable: "e".repeat(64) },
  ]) {
    await expect(
      observeDevelopment("window-hardening", {
        inspect,
        native: async () => ({ ...desktop, ...changed }),
        api,
      }),
    ).rejects.toThrow("observation");
  }
  for (const changed of [
    { accepted: 0 },
    { activeWriters: 2 },
    { episode: "9".repeat(64) },
    { run: "8".repeat(64) },
    { failures: 1 },
  ]) {
    await expect(
      observeDevelopment("window-hardening", {
        inspect,
        native,
        api: async () => ({ ...outcomes, ...changed }),
      }),
    ).rejects.toThrow("observation");
  }
  await expect(observeDevelopment("window-hardening", { inspect, native })).rejects.toThrow("observation");
  await expect(observeDevelopment("window-hardening", { inspect, api })).rejects.toThrow("observation");
  const alternate = vi
    .fn()
    .mockResolvedValueOnce(await inspect())
    .mockResolvedValueOnce({ ...(await inspect()), archive: "9".repeat(64) });
  await expect(observeDevelopment("window-hardening", { inspect: alternate, native, api })).rejects.toThrow(
    "observation",
  );
});

it.each([
  ["--installed", "--scenario", "window-hardening"],
  ["--installed", "--scenario", "desktop-continuity"],
  ["--installed", "--scenario", "installed-upgrade", "other"],
  ["--directory", "--scenario", "invalid"],
] as const)("does not accept missing protected providers or unsupported arguments %j", (...args) => {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 10000,
    env: { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: undefined },
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim()).toBe("Desktop observation unavailable");
});
