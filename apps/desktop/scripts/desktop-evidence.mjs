// This inventory is a comparison tool for a reviewer. A matching private
// reference cannot launch a protected job, authenticate a runner or authorize
// a release. The protected observer uses the independent installed verifier.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { observeInstalled } from "./native-observer.mjs";

const desktop = ["darwin-arm64", "linux-x64", "win32-x64"];
const service = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const all = [...new Set([...desktop, ...service])];
const portable = ["portable"];
const plan = [];
function requireCases(requirement, kind, targets, positive, negative) {
  for (const [checks, refusal] of [
    [positive, false],
    [negative, true],
  ]) {
    for (const check of checks) {
      for (const target of targets) plan.push({ requirement, check, kind, target, negative: refusal });
    }
  }
}

// Each negative check is a required observation of a refusal. Its successful
// outcome is still "passed". Neither a failed run nor a skip counts as a refusal.
requireCases(
  "RUNTIME-05",
  "synthetic",
  portable,
  ["common-mode", "versioned-catalog"],
  ["agent-cap", "tainted-input", "unsupported-mode"],
);
requireCases(
  "RUNTIME-05",
  "disposable-integration",
  portable,
  ["mode-recheck"],
  ["permission-withdrawn", "foreign-tenant"],
);
requireCases(
  "RUNTIME-05",
  "authorized-provider",
  desktop,
  ["provider-codex", "provider-claude"],
  ["provider-cap"],
);
requireCases("RUNTIME-05", "signed-installed", ["linux-x64"], ["linux-preflight"], ["sandbox-unavailable"]);

requireCases(
  "RUNTIME-08",
  "disposable-integration",
  portable,
  ["admitted-base", "later-commit", "diff-boundary", "linked-branch"],
  ["legacy-base", "unsafe-reply", "cross-tenant-diff"],
);
requireCases(
  "RUNTIME-08",
  "signed-installed",
  desktop,
  ["repository-state", "dirty-tree"],
  ["binding-changed"],
);

requireCases(
  "RUNTIME-10",
  "disposable-integration",
  portable,
  ["separate-copy", "browser-checkout"],
  ["alias-conflict", "repeat-choice"],
);
requireCases(
  "RUNTIME-10",
  "signed-installed",
  desktop,
  ["lease-race", "orphan-recovery"],
  ["first-mutation"],
);
requireCases(
  "RUNTIME-10",
  "packaged-service",
  service,
  ["service-install", "service-self-update"],
  ["service-legacy", "service-target-mismatch"],
);

requireCases(
  "DESK-01",
  "packaged",
  desktop,
  ["bundled-workspace", "all-routes", "renderer-origin", "viewer-isolation"],
  ["remote-html", "csrf-refusal"],
);
requireCases(
  "DESK-01",
  "signed-installed",
  desktop,
  ["window-hardening", "shortcut-focus", "realtime-reauth"],
  ["unknown-window"],
);

requireCases(
  "DESK-02",
  "synthetic",
  portable,
  ["descriptor-3", "local-status"],
  ["control-rotation", "role-isolation"],
);
requireCases(
  "DESK-02",
  "packaged",
  desktop,
  ["standalone-runtime", "daemon-adoption", "folder-recovery"],
  ["second-daemon"],
);
requireCases(
  "DESK-02",
  "signed-installed",
  desktop,
  ["host-ipc", "owner-survival", "explicit-stop"],
  ["untrusted-peer", "wrong-instance"],
);

requireCases(
  "DESK-04",
  "disposable-integration",
  portable,
  ["signed-enrollment", "combined-verification"],
  ["retired-token"],
);
requireCases("DESK-04", "packaged", desktop, ["archive-integrity"], ["inspection-fuses"]);
requireCases(
  "DESK-04",
  "signed-installed",
  desktop,
  ["credential-store", "first-publisher"],
  ["locked-store"],
);
requireCases("DESK-04", "installed-transition", desktop, ["installed-upgrade"], ["installer-recovery"]);
requireCases(
  "DESK-04",
  "protected-release",
  desktop,
  ["publisher-signature", "stable-feed", "protected-observation"],
  ["invalid-publisher", "downgrade", "stale-cache"],
);

requireCases(
  "DESK-05",
  "disposable-integration",
  portable,
  ["signed-park", "cursor-reconciliation", "approval-survival"],
  ["stale-command", "lost-owner", "device-revocation"],
);
requireCases(
  "DESK-05",
  "instrumented-development",
  ["darwin-arm64", "linux-x64"],
  ["development-picker"],
  [],
);
requireCases("DESK-05", "signed-installed", desktop, ["installed-continuity"], ["revoked-wake"]);
requireCases("DESK-05", "physical-wake", desktop, ["physical-wake", "short-park"], ["owner-death"]);

export function desktopCoverage() {
  return plan.map((slot) => ({ ...slot }));
}
const unavailable = () => new Error("Desktop evidence unavailable");
function check(value) {
  if (!value) throw unavailable();
}
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const inputs = z.strictObject({
  revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  source: digest,
  fixtures: digest,
  tools: digest,
  policy: digest,
});
const image = z.strictObject({
  executable: digest,
  archive: digest,
  daemon: digest,
  checkout: digest,
  control: digest,
});
// An instrumented build has no signed archive. A service's lockfile and
// bundle cannot stand in for a desktop archive on the same CPU.
const local = z.strictObject({ host: z.enum(all), runner: digest });
const development = z.strictObject({ executable: digest, build: digest });
const bundle = z.strictObject({ daemon: digest, lockfile: digest, checkout: digest, control: digest });
const transition = image
  .extend({ predecessor: digest, priorArchive: digest, priorExecutable: digest, feed: digest })
  .refine((x) => x.archive !== x.priorArchive);
const coordinate = z.strictObject({
  kind: z.enum([...new Set(plan.map((row) => row.kind))]),
  target: z.enum([...all, ...portable]),
  authorization: digest,
  binaries: z.union([image, local, development, bundle, transition]),
});
function checkBinaries({ kind, target, binaries }) {
  if (target === "portable") return local.parse(binaries);
  if (kind === "instrumented-development") return development.parse(binaries);
  if (kind === "packaged-service") return bundle.parse(binaries);
  if (kind === "installed-transition") return transition.parse(binaries);
  return image.parse(binaries);
}
const key = ({ kind, target }) => `${kind}:${target}`;
const rowKey = (row) => `${key(row)}:${row.check}`;
const supported = new Set(plan.map(key));
const required = new Map(plan.map((row) => [rowKey(row), row]));
check(required.size === plan.length);
const review = z.strictObject({ inputs, targets: z.array(coordinate).max(supported.size) });
const attempt = z
  .strictObject({
    result: z.enum(["passed", "failed", "skipped"]),
    durationMs: z.int().min(0).max(86400000),
    reason: z
      .enum([
        "assertion",
        "timeout",
        "unavailable",
        "authorization",
        "platform",
        "provider",
        "publisher",
        "storage",
        "artifact",
        "configuration",
      ])
      .nullable(),
  })
  .refine((row) => (row.result === "passed") === (row.reason === null));
const row = coordinate.extend({
  inputs,
  check: z.enum([...new Set(plan.map((row) => row.check))]),
  reference: digest,
  attempts: z.array(attempt).min(1).max(16),
});
function selection(value) {
  const expected = review.parse(value);
  const targets = new Map();
  for (const target of expected.targets) {
    const tag = key(target);
    check(supported.has(tag) && !targets.has(tag));
    checkBinaries(target);
    targets.set(tag, target);
  }
  return { inputs: expected.inputs, targets };
}

// Retain only enumerated fields and digests. In particular, no exception text,
// paths, content, host IDs or private outcome details enter this object.
function reconcile(slot, expected, candidate) {
  const attempts = candidate?.attempts ?? [];
  const firstFailure = attempts.find((t) => t.result === "failed")?.reason ?? null;
  const skips = attempts.filter((t) => t.result === "skipped").length;
  const target = expected.targets.get(key(slot));
  function state() {
    if (!candidate) return "missing";
    if (!target) return "unreviewed";
    if (
      !isDeepStrictEqual(expected.inputs, candidate.inputs) ||
      target.authorization !== candidate.authorization ||
      !isDeepStrictEqual(target.binaries, candidate.binaries)
    )
      return "stale";
    if (skips) return "skipped";
    if (attempts.at(-1)?.result === "failed") return "failed";
    if (attempts.length !== 1) return "retried";
    return "matched";
  }
  return {
    ...slot,
    state: state(),
    attempts: attempts.length,
    retries: Math.max(0, attempts.length - 1),
    skips,
    firstFailure,
    observation: candidate ?? null,
  };
}
export function reviewDesktopEvidence(policy, observations) {
  try {
    const expected = selection(policy);
    const entries = z.array(row).max(required.size).parse(observations);
    const observed = new Map();
    const references = new Set();
    for (const item of entries) {
      const id = rowKey(item);
      check(required.has(id) && !observed.has(id) && !references.has(item.reference));
      checkBinaries(item);
      references.add(item.reference);
      observed.set(id, item);
    }
    const rows = plan.map((slot) => reconcile(slot, expected, observed.get(rowKey(slot))));
    const requirements = [...new Set(plan.map((slot) => slot.requirement))].map((requirement) => {
      const open = rows.filter((r) => r.requirement === requirement && r.state !== "matched").length;
      return { requirement, open, state: open ? "open" : "ready-for-review" };
    });
    return { inputs: expected.inputs, targets: [...expected.targets.values()], requirements, rows };
  } catch {
    throw unavailable();
  }
}

// Synthetic tests can exercise the comparison. Only observeInstalled can
// measure the actual application and correlate two independent observations.
const policy = coordinate.extend({
  inputs,
  kind: z.literal("signed-installed"),
  target: z.enum(desktop),
  binaries: image,
});
const number = z.int().positive();
const actor = z.strictObject({
  process: number,
  owner: number,
  instance: digest,
  session: digest,
  device: digest,
  approval: digest,
  base: digest,
  writers: z.literal(1),
  mode: z.literal("plan"),
  cursor: number,
});
const event = { run: digest, episode: digest, elapsedMs: z.int().min(0).max(3600000) };
const samples = policy.extend({
  ...event,
  process: number,
  endpointOwner: number,
  daemons: z.literal(1),
  roles: z
    .array(z.enum(["onboarding", "offline", "login", "main", "quick", "chat", "file"]))
    .min(1)
    .max(7),
  launch: z.literal("os"),
  controls: z.literal("accessibility"),
  mode: z.literal("ordinary"),
  injected: z.literal(false),
  inspected: z.literal(false),
  nodeOptions: z.literal(false),
  runAsNode: z.literal(false),
  inspectArgs: z.literal(false),
  archive: digest,
  executable: digest,
});
const records = z.strictObject({
  ...event,
  policy,
  before: actor,
  after: actor,
  accepted: z.literal(2),
  activeWriters: z.literal(1),
  failures: z.literal(0),
  executions: z.literal(2),
  prompts: z.literal(2),
  head: digest,
  approvals: z.literal(1),
  separateCopies: z.literal(1),
  rejected: z.literal(1),
  staleDispatches: z.literal(0),
  cachedCommands: z.literal(0),
  revoked: z.literal(true),
});
const journey = z.strictObject({ samples, records });
export function checkContinuityEvents(pins, values) {
  try {
    const expected = policy.parse(pins);
    const { samples: ui, records: api } = journey.parse(values);
    const { before, after } = api;
    check(
      isDeepStrictEqual(
        policy.parse({
          kind: ui.kind,
          target: ui.target,
          authorization: ui.authorization,
          binaries: ui.binaries,
          inputs: ui.inputs,
        }),
        expected,
      ) && isDeepStrictEqual(api.policy, expected),
    );
    check(
      ui.run === api.run &&
        ui.episode === api.episode &&
        ui.archive === expected.binaries.archive &&
        ui.executable === expected.binaries.executable,
    );
    check(
      ui.roles.includes("main") &&
        new Set(ui.roles).size === ui.roles.length &&
        ui.process === after.process &&
        ui.endpointOwner === after.owner,
    );
    check(
      before.owner !== before.process &&
        after.owner !== after.process &&
        before.process !== after.process &&
        after.cursor > before.cursor &&
        after.base !== api.head,
    );
    check(isDeepStrictEqual(after, { ...before, process: after.process, cursor: after.cursor }));
  } catch {
    throw unavailable();
  }
}

// A protected host invokes this module outside the unchanged application.
// The independent observer checks the release, archive, fuses and publisher
// before starting the journey, then remeasures the same installed image.
export async function observeDesktopContinuity(expected, runner) {
  try {
    const reviewed = selection(expected);
    const target = reviewed.targets.get(`signed-installed:${process.platform}-${process.arch}`);
    check(target && runner && !("inspect" in runner));
    const context = policy.parse({ ...target, inputs: reviewed.inputs });
    check(context.inputs.revision.length === 40);
    let native;
    const result = await observeInstalled("desktop-continuity", {
      installedResources: runner.installedResources.bind(runner),
      verifyPublisher: runner.verifyPublisher.bind(runner),
      async native(challenge) {
        await runner.launch(challenge);
        await runner.accessibility(challenge);
        native = samples.parse(await runner.native(challenge));
        const {
          run,
          episode,
          elapsedMs,
          process,
          endpointOwner,
          daemons,
          roles,
          mode,
          launch,
          inspected,
          archive,
          executable,
        } = native;
        return {
          run,
          episode,
          elapsedMs,
          process,
          endpointOwner,
          daemons,
          roles,
          mode,
          launch,
          inspected,
          archive,
          executable,
        };
      },
      async api(challenge) {
        const api = records.parse(await runner.api(challenge));
        checkContinuityEvents(context, { samples: native, records: api });
        const { run, episode, elapsedMs, accepted, failures, activeWriters } = api;
        return { run, episode, elapsedMs, accepted, failures, activeWriters };
      },
    });
    return { ...context, ...result };
  } catch {
    throw unavailable();
  }
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === "--inventory") {
    console.log(JSON.stringify(desktopCoverage()));
  } else {
    console.error(unavailable().message);
    process.exitCode = 1;
  }
}
