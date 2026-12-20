import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const source = new URL("../../scripts/desktop-evidence.mjs", import.meta.url);
const unavailable = "Desktop evidence unavailable";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const desktop = ["darwin-arm64", "linux-x64", "win32-x64"];
type Slot = { requirement: string; kind: string; target: string; check: string; negative: boolean };
type Observation = Slot & {
  state: string;
  attempts: number;
  retries: number;
  skips: number;
  firstFailure: string | null;
};
type Review = { rows: Observation[]; requirements: Array<{ requirement: string; state: string }> };
async function evidence() {
  return (await import(source.href)) as {
    desktopCoverage(): Slot[];
    reviewDesktopEvidence(review: unknown, rows: unknown): Review;
    observeDesktopContinuity(review: unknown, runner?: unknown): Promise<unknown>;
    checkContinuityEvents(policy: unknown, observations: unknown): void;
  };
}

const inputs = {
  revision: digest("source commit").slice(0, 40),
  source: digest("all production inputs"),
  fixtures: digest("all test and runner inputs"),
  tools: digest("lockfile, runtime and SDKs"),
  policy: digest("approved authority and target policy"),
};
const target = ({ kind, target }: Slot) => {
  const key = `${kind}:${target}`;
  const image = {
    executable: digest(`entry:${key}`),
    archive: digest(`resources:${key}`),
    daemon: digest(`daemon:${key}`),
    checkout: digest(`checkout:${key}`),
    control: digest(`control:${key}`),
  };
  function binaries(): Record<string, string> {
    if (target === "portable") return { host: "darwin-arm64", runner: digest("tooling") };
    if (kind === "instrumented-development")
      return { executable: image.executable, build: digest("staged build") };
    if (kind === "packaged-service")
      return {
        daemon: image.daemon,
        lockfile: digest("lock"),
        checkout: image.checkout,
        control: image.control,
      };
    if (kind === "installed-transition")
      return {
        ...image,
        predecessor: digest("N-1"),
        priorArchive: digest("prior archive"),
        priorExecutable: digest("prior executable"),
        feed: digest("feed"),
      };
    return image;
  }
  return { kind, target, authorization: digest(`authority:${key}`), binaries: binaries() };
};
const attempt = { result: "passed", durationMs: 31, reason: null };
async function fixture() {
  const { desktopCoverage, reviewDesktopEvidence } = await evidence();
  const slots = desktopCoverage();
  const targets = [...new Map(slots.map((slot) => [`${slot.kind}:${slot.target}`, target(slot)])).values()];
  const review = { inputs, targets };
  // These exercise the comparison only. No JSON input grants release authority.
  const rows = slots.map((slot) => ({
    ...target(slot),
    inputs,
    check: slot.check,
    reference: digest(JSON.stringify(slot)),
    attempts: [attempt],
  }));
  const audit = (changes: unknown = rows, expected: unknown = review) =>
    reviewDesktopEvidence(expected, changes);
  return { slots, rows, review, audit };
}

it("maps every requirement to fixed sources, native targets and explicit negative outcomes", async () => {
  const { slots, audit } = await fixture();
  const report = audit();
  expect(report.requirements.map((r) => r.requirement).sort()).toEqual([
    "DESK-01",
    "DESK-02",
    "DESK-04",
    "DESK-05",
    "RUNTIME-05",
    "RUNTIME-08",
    "RUNTIME-10",
  ]);
  expect(report.requirements.every((r) => r.state === "ready-for-review")).toBe(true);
  expect(report).not.toHaveProperty("release");
  expect(report).not.toHaveProperty("passed");
  for (const { requirement } of report.requirements) {
    const selected = slots.filter((s) => s.requirement === requirement);
    expect(selected.some((s) => s.negative)).toBe(true);
    expect(selected.some((s) => !s.negative)).toBe(true);
    for (const platform of desktop) expect(selected.some((s) => s.target === platform)).toBe(true);
  }
  for (const check of [
    "installed-upgrade",
    "installer-recovery",
    "physical-wake",
    "installed-continuity",
    "host-ipc",
    "first-publisher",
    "window-hardening",
    "credential-store",
    "lease-race",
  ]) {
    expect(
      slots
        .filter((r) => r.check === check)
        .map((r) => r.target)
        .sort(),
    ).toEqual(desktop);
  }
  for (const check of ["service-install", "service-self-update", "service-legacy"]) {
    expect(
      slots
        .filter((r) => r.check === check)
        .map((r) => r.target)
        .sort(),
    ).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
  }
  for (const kind of [
    "synthetic",
    "disposable-integration",
    "instrumented-development",
    "packaged",
    "signed-installed",
    "physical-wake",
    "authorized-provider",
    "protected-release",
  ]) {
    expect(slots.some((s) => s.kind === kind)).toBe(true);
  }
  for (const check of [
    "provider-codex",
    "provider-claude",
    "retired-token",
    "permission-withdrawn",
    "stale-command",
    "browser-checkout",
    "linux-preflight",
    "standalone-runtime",
    "renderer-origin",
    "shortcut-focus",
    "combined-verification",
  ]) {
    expect(slots.some((s) => s.check === check)).toBe(true);
  }
});

it("keeps the affected requirement open for each missing result, including every refusal and service pair", async () => {
  const { slots, rows, audit } = await fixture();
  for (const [i, slot] of slots.entries()) {
    const missing = audit(rows.filter((_, j) => i !== j));
    expect(missing.rows.filter((row) => row.state === "missing")).toEqual([expect.objectContaining(slot)]);
    expect(missing.requirements.find((r) => r.requirement === slot.requirement)?.state).toBe("open");
  }
  expect(audit([]).requirements.every((r) => r.state === "open")).toBe(true);
});

it("invalidates only matching attempts when a target pin changes and invalidates all prior results when a source changes", async () => {
  const { rows, review, audit } = await fixture();
  for (const key of Object.keys(inputs)) {
    const update = { ...inputs, [key]: key === "revision" ? "d".repeat(40) : digest("different") };
    expect(audit(rows, { ...review, inputs: update }).rows.every((r) => r.state === "stale")).toBe(true);
  }
  const i = review.targets.findIndex((t) => t.kind === "signed-installed" && t.target === "win32-x64");
  const chosen = review.targets[i]!;
  for (const change of [
    { authorization: digest("revised authorization") },
    ...Object.keys(chosen.binaries).map((k) => ({ binaries: { ...chosen.binaries, [k]: digest("other") } })),
  ]) {
    const targets = review.targets.map((t, j) => (i === j ? { ...t, ...change } : t));
    const status = audit(rows, { ...review, targets });
    for (const row of status.rows) {
      expect(row.state).toBe(row.target === chosen.target && row.kind === chosen.kind ? "stale" : "matched");
    }
  }
  expect(
    audit(rows, { ...review, targets: review.targets.filter((_, j) => i !== j) }).rows.some(
      (r) => r.state === "unreviewed",
    ),
  ).toBe(true);
});

it("keeps build inputs separate from desktop images, service payloads and signed transitions", async () => {
  const { rows, audit } = await fixture();
  const service = rows.find((item) => item.check === "service-install")!;
  const desktop = rows.find((item) => item.check === "archive-integrity")!;
  const upgrade = rows.find((item) => item.check === "installed-upgrade")!;
  expect(service.kind).toBe("packaged-service");
  expect(upgrade.kind).toBe("installed-transition");
  for (const value of [service, upgrade, rows[0], rows.find((item) => item.check === "development-picker")]) {
    expect(() => audit([{ ...value, binaries: desktop.binaries }])).toThrow(new Error(unavailable));
  }
  expect(() => audit([desktop, { ...service, reference: desktop.reference }])).toThrow(
    new Error(unavailable),
  );
});

it("counts retries, skips and the first failed attempt even when the final attempt succeeds", async () => {
  const { rows, audit } = await fixture();
  const failure = { result: "failed", reason: "timeout", durationMs: 20 };
  const skip = { result: "skipped", reason: "unavailable", durationMs: 0 };
  for (const [attempts, expected] of [
    [[failure], { state: "failed", attempts: 1, firstFailure: "timeout", retries: 0, skips: 0 }],
    [[skip], { state: "skipped", attempts: 1, firstFailure: null, retries: 0, skips: 1 }],
    [
      [failure, { ...failure, reason: "assertion" }, attempt],
      { state: "retried", attempts: 3, firstFailure: "timeout", retries: 2, skips: 0 },
    ],
    [[skip, attempt], { state: "skipped", attempts: 2, firstFailure: null, retries: 1, skips: 1 }],
  ] as const) {
    const report = audit([{ ...rows[0], attempts }, ...rows.slice(1)]);
    expect(report.rows[0]).toMatchObject(expected);
    expect(report.requirements.some((r) => r.state === "open")).toBe(true);
  }
});

it("rejects class substitution, duplicates, missing authorization and private fields at every depth", async () => {
  const { rows, review, audit } = await fixture();
  const installed = rows.find((r) => r.check === "installed-upgrade")!;
  const privateText = "private diagnostic";
  for (const change of [
    { target: "win32-arm64" },
    { kind: "synthetic" },
    { check: "unknown" },
    { authorization: undefined },
    { inputs: { ...inputs, revision: "unbound" } },
    { binaries: { ...installed.binaries, issuer: privateText } },
    { reference: privateText },
    { pid: 423 },
    { attempts: [] },
    { attempts: [{ ...attempt, reason: privateText }] },
    { attempts: [{ ...attempt, result: "failed" }] },
    { attempts: [{ ...attempt, details: privateText }] },
    { attempts: [{ ...attempt, durationMs: 1e9 }] },
  ])
    expect(() => audit([{ ...installed, ...change }])).toThrow(new Error(unavailable));
  expect(() => audit([installed, installed])).toThrow(new Error(unavailable));
  expect(() => audit([installed], { ...review, targets: [...review.targets, review.targets[0]] })).toThrow(
    new Error(unavailable),
  );
  expect(() => audit([installed], { ...review, inputs: { ...inputs, raw: privateText } })).toThrow(
    new Error(unavailable),
  );
  expect(JSON.stringify(audit())).not.toContain(privateText);
});

function observation() {
  const policy = {
    inputs,
    ...target({
      check: "installed-continuity",
      kind: "signed-installed",
      target: "darwin-arm64",
      requirement: "DESK-05",
      negative: false,
    }),
  };
  const run = digest("run"),
    episode = digest("episode");
  const lease = {
    owner: 12,
    instance: digest("instance"),
    session: digest("session"),
    device: digest("device"),
    approval: digest("approval"),
    base: digest("base"),
    writers: 1,
    mode: "plan",
  };
  const samples = {
    launch: "os",
    controls: "accessibility",
    inspected: false,
    injected: false,
    nodeOptions: false,
    runAsNode: false,
    inspectArgs: false,
    run,
    episode,
    ...policy,
    process: 21,
    endpointOwner: 12,
    roles: ["main"],
    daemons: 1,
    mode: "ordinary",
    archive: policy.binaries.archive,
    executable: policy.binaries.executable,
    elapsedMs: 360,
  };
  const records = {
    run,
    episode,
    policy,
    before: { ...lease, process: 20, cursor: 3 },
    after: { ...lease, process: 21, cursor: 8 },
    accepted: 2,
    activeWriters: 1,
    failures: 0,
    elapsedMs: 338,
    executions: 2,
    prompts: 2,
    head: digest("later"),
    approvals: 1,
    separateCopies: 1,
    rejected: 1,
    staleDispatches: 0,
    cachedCommands: 0,
    revoked: true,
  };
  return { policy, samples, records };
}

it("correlates the independently protected process, API, challenge, image and writer without retaining raw identifiers", async () => {
  const { checkContinuityEvents } = await evidence();
  const { policy, samples, records } = observation();
  expect(checkContinuityEvents(policy, { samples, records })).toBeUndefined();
  for (const changes of [
    { launch: "inspector" },
    { inspected: true },
    { injected: true },
    { nodeOptions: true },
    { runAsNode: true },
    { inspectArgs: true },
    { controls: "debugger" },
    { roles: ["login"] },
    { mode: "proof" },
    { daemons: 2 },
    { endpointOwner: 32 },
    { archive: digest("changed") },
    { executable: digest("changed") },
    { authorization: digest("changed") },
    { private: "do not return" },
  ])
    expect(() => checkContinuityEvents(policy, { samples: { ...samples, ...changes }, records })).toThrow(
      new Error(unavailable),
    );
  for (const changes of [
    { run: digest("other") },
    { episode: digest("other") },
    { policy: { ...policy, target: "linux-x64" } },
    { after: records.before },
    { after: { ...records.after, cursor: 3 } },
    { after: { ...records.after, session: digest("other") } },
    { after: { ...records.after, owner: 13 } },
    { after: { ...records.after, instance: digest("other") } },
    { after: { ...records.after, approval: digest("other") } },
    { after: { ...records.after, base: digest("other") } },
    { executions: 3 },
    { head: records.after.base },
    { activeWriters: 2 },
    { failures: 1 },
    { separateCopies: 0 },
    { approvals: 0 },
    { rejected: 0 },
    { staleDispatches: 1 },
    { cachedCommands: 1 },
    { revoked: false },
  ])
    expect(() => checkContinuityEvents(policy, { samples, records: { ...records, ...changes } })).toThrow(
      new Error(unavailable),
    );
});

it("leaves the actual observer and publishing path closed to reports and unconfigured runners", async () => {
  const { observeDesktopContinuity } = await evidence();
  const { review } = await fixture();
  const launch = vi.fn();
  for (const runner of [undefined, { launch }, { inspect: launch, launch }, observation()]) {
    await expect(observeDesktopContinuity(review, runner)).rejects.toThrow(new Error(unavailable));
  }
  expect(launch).not.toHaveBeenCalled();
  const cmd = spawnSync(process.execPath, [fileURLToPath(source), "--installed"], {
    encoding: "utf8",
    timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot },
  });
  expect(cmd.status).toBe(1);
  expect(cmd.stdout).toBe("");
  expect(cmd.stderr.trim()).toBe(unavailable);
});
