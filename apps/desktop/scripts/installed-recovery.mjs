// Independent recovery evidence. No fixture, manual migration or serialized
// observation is admissible as an ongoing signed-to-signed upgrade.
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  formats,
  manualFixture,
  migrationFixture,
  recoveryFixture,
} from "../e2e/support/installed-profile.ts";
import {
  checkUpgrade,
  finishInstalled,
  installationSample,
  prepareInstalled,
  reopenInstalled,
  reviewedInputs,
} from "./installed-upgrade.mjs";

const denied = () => new Error("Installed recovery unavailable");
function check(value) {
  if (!value) throw denied();
}

const phases = {
  interrupted: "transfer",
  publisher: "verification",
  busy: "hold",
  unwritable: "destination",
  swap: "swap",
  restart: "first-restart",
};
const fault = z.enum(Object.keys(phases));
const failure = z.strictObject({
  stage: z.enum(Object.values(phases)),
  outcome: z.enum(["retained", "rolled-back"]),
  active: z.int().min(0).max(1),
  attemptedArchive: installationSample.shape.archive.nullable(),
  journey: installationSample.shape.journey,
  interval: installationSample.shape.interval,
  process: z.int().positive(),
  owner: z.int().positive(),
  cursor: z.int().positive(),
  elapsedMs: z.int().min(1).max(3_600_000),
  reopened: z.literal(true),
});
const evidence = z.strictObject({ fault, before: installationSample, failure, retry: z.unknown() });
const manualSample = installationSample.extend({ format: z.enum(["deb", "dmg", "mac-app", "appimage"]) });
const manual = z.strictObject({
  before: manualSample,
  after: manualSample,
  reason: z.enum(["deb", "dmg", "unwritable"]),
  installed: z.literal(0),
  action: z.literal("openRelease"),
});
const migration = z.strictObject({
  inputs: z.unknown(),
  method: z.literal("manual"),
  publisherVerified: z.literal(true),
  before: installationSample.extend({ signed: z.literal(false), publisher: z.null(), feed: z.null() }),
  after: installationSample,
  authorization: z.enum(["retained", "owner-recovered"]),
  recovery: z
    .strictObject({
      locked: z.literal(true),
      approved: z.literal(true),
      retired: installationSample.shape.registration,
      active: installationSample.shape.registration,
    })
    .nullable(),
});

function reopened(before, after) {
  check(
    before.interval !== after.interval &&
      before.challenge !== after.challenge &&
      before.cursor < after.cursor,
  );
  check(before.process !== before.owner && before.process !== after.process && after.process !== after.owner);
  for (const key of Object.keys(before)) {
    if (!["interval", "challenge", "process", "owner", "cursor", "documents"].includes(key))
      check(before[key] === after[key]);
  }
}

function restored(before, interruption, previous, reason, archive) {
  check(
    interruption.journey === before.journey &&
      interruption.interval === before.interval &&
      interruption.process === before.process &&
      interruption.owner === before.owner,
  );
  check(interruption.stage === phases[reason] && interruption.active === (reason === "busy" ? 1 : 0));
  const swap = reason === "swap" || reason === "restart";
  check(interruption.outcome === (swap ? "rolled-back" : "retained"));
  check(interruption.attemptedArchive === (reason === "restart" ? archive : null));
  if (swap) check(new Set([before.process, before.owner, previous.process, previous.owner]).size === 4);
  check(before.cursor < interruption.cursor && interruption.cursor < previous.cursor);
  reopened(before, previous);
}

// Reopening and the retry share the very same sample. A replacement profile
// that happens to open the same project cannot satisfy this check.
export function checkRecovery(value) {
  try {
    const { fault, before, failure, retry } = evidence.parse(value);
    checkUpgrade(retry);
    restored(before, failure, retry.before, fault, retry.inputs.successor.archive);
  } catch {
    throw denied();
  }
}

export function checkManual(value) {
  try {
    const { reason, before, after } = manual.parse(value);
    const { platform, arch, format } = before;
    check((platform === "darwin" && arch === "arm64") || (platform === "linux" && arch === "x64"));
    if (reason === "deb") check(platform === "linux" && format === "deb");
    else if (reason === "dmg") check(platform === "darwin" && format === "dmg");
    else check(format === formats[platform]);
    reopened(before, after);
  } catch {
    throw denied();
  }
}

export function checkMigration(value) {
  try {
    const { inputs, before, after, authorization, recovery } = migration.parse(value);
    const expected = reviewedInputs(inputs);
    check(expected.platform === "darwin");
    for (const item of [before, after])
      check(
        item.platform === "darwin" &&
          item.arch === "arm64" &&
          item.format === "mac-app" &&
          item.process !== item.owner,
      );
    for (const key of ["archive", "executable", "payload", "version", "revision"])
      check(before[key] === expected.predecessor[key]);
    for (const [key, field] of Object.entries(expected.successor)) check(after[key] === field);
    for (const key of [
      "osAccount",
      "installation",
      "journey",
      "account",
      "device",
      "project",
      "session",
      "intent",
    ])
      check(before[key] === after[key]);
    check(
      before.process !== after.process &&
        before.owner !== after.owner &&
        before.cursor < after.cursor &&
        before.challenge !== after.challenge &&
        before.interval !== after.interval,
    );
    check(before.queued === 1 && before.completed === 0 && after.queued === 0 && after.completed === 1);
    check((before.registration === after.registration) === (authorization === "retained"));
    if (authorization === "retained") check(recovery === null);
    else
      check(recovery && recovery.retired === before.registration && recovery.active === after.registration);
  } catch {
    throw denied();
  }
}

export function dryRecovery() {
  let retries = 0;
  let retained = 0;
  let rolledBack = 0;
  const manual = { deb: 0, dmg: 0, unwritable: 0 };
  for (const platform of Object.keys(formats)) {
    for (const reason of fault.options) {
      const trace = recoveryFixture(platform, reason);
      checkRecovery(trace);
      if (trace.failure.outcome === "retained") retained++;
      else rolledBack++;
      retries++;
    }
    if (platform === "win32") continue;
    for (const reason of ["unwritable", platform === "darwin" ? "dmg" : "deb"]) {
      checkManual(manualFixture(platform, reason));
      manual[reason]++;
    }
  }
  checkMigration(migrationFixture(false));
  checkMigration(migrationFixture(true));
  return {
    kind: "synthetic",
    scenario: "installed-recovery",
    retained,
    rolledBack,
    retries,
    manual,
    migration: 1,
    ownerRecovery: 1,
    installed: 0,
  };
}

const issued = new WeakMap();
// The provider supplies a fresh disposable machine and user for each fault.
// It must observe recovery and an OS reopen before the normal retry. Native
// migration and manual paths require separate review. Neither affects this gate.
export async function observeRecovery(runner) {
  try {
    const accounts = new Set();
    const machines = new Set();
    const rows = [];
    let expected;
    let expiresAt = Number.POSITIVE_INFINITY;
    for (const reason of fault.options) {
      const context = await prepareInstalled(runner, "installed-recovery", reason);
      const { host, journey, before } = context;
      const approved = reviewedInputs(context.inputs);
      expected ??= approved;
      check(isDeepStrictEqual(approved, expected));
      check(!accounts.has(host.account) && !machines.has(host.instance));
      accounts.add(host.account);
      machines.add(host.instance);
      expiresAt = Math.min(expiresAt, context.expiresAt);
      check(Date.now() < expiresAt);
      const challenge = randomBytes(32).toString("hex");
      const action = z
        .strictObject({
          challenge: z.literal(challenge),
          method: z.literal("accessibility"),
          reason: z.literal(reason),
          failure,
        })
        .parse(await runner.accessibility({ journey, challenge, action: "recover-and-reopen", reason }));
      const original = await reopenInstalled(context);
      restored(before, action.failure, original, reason, approved.successor.archive);
      const retry = await finishInstalled(context, original);
      checkRecovery({ fault: reason, before, failure: action.failure, retry });
      rows.push(
        Object.freeze({
          fault: reason,
          outcome: action.failure.outcome,
          elapsedMs: action.failure.elapsedMs + retry.event.elapsedMs,
          retried: 1,
        }),
      );
    }
    check(Date.now() < expiresAt);
    const receipt = Object.freeze({
      kind: "signed-installed",
      scenario: "installed-recovery",
      platform: expected.platform,
      arch: expected.arch,
      format: expected.format,
      predecessor: Object.freeze(expected.predecessor),
      successor: Object.freeze(expected.successor),
      rows: Object.freeze(rows),
    });
    issued.set(receipt, { expiresAt, expected });
    return receipt;
  } catch {
    throw denied();
  }
}

export function requireRecovery(receipt, expected) {
  try {
    const record = issued.get(receipt);
    check(
      record && Date.now() < record.expiresAt && isDeepStrictEqual(record.expected, reviewedInputs(expected)),
    );
  } catch {
    throw denied();
  }
}

if (import.meta.main) {
  try {
    const [mode = "--dry-run", ...extra] = process.argv.slice(2);
    check(extra.length === 0 && (mode === "--dry-run" || mode === "--protected-native"));
    const result = mode === "--protected-native" ? await observeRecovery() : dryRecovery();
    console.log(JSON.stringify(result));
  } catch {
    console.error(denied().message);
    process.exitCode = 1;
  }
}
