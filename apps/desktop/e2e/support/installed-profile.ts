// Test-only installation model. Every "image" here is inert text under a
// fresh private directory. Even a complete transition is never native proof.
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const formats = { darwin: "mac-app", win32: "nsis-user", linux: "appimage" } as const;
export type Platform = keyof typeof formats;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const payloadDigest = (value: string) => createHash("sha512").update(value).digest("hex");
const nonce = () => randomBytes(32).toString("hex");

function image(platform: Platform, version: string) {
  const arch = platform === "darwin" ? "arm64" : "x64";
  // Linux may reuse an identical Electron executable. The application
  // archive and the signed package must still change.
  const executable = platform === "linux" ? "linux executable" : platform + version;
  const archive = JSON.stringify({ platform, arch, version });
  const approved = {
    version,
    revision: digest(`source ${archive}`).slice(0, 40),
    archive: digest(archive),
    executable: digest(executable),
    publisher: digest(platform),
    feed: digest(`feed ${archive}`),
    payload: payloadDigest(archive + executable),
  };
  return { approved, executable, archive, arch };
}

function disposable<T>(use: (root: string) => T) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-installed-")));
  const owned = lstatSync(root, { bigint: true });
  function cleanup() {
    const current = lstatSync(root, { bigint: true });
    if (
      current.dev !== owned.dev ||
      current.ino !== owned.ino ||
      !current.isDirectory() ||
      realpathSync(root) !== root
    )
      throw new Error("Fixture unavailable");
    rmSync(root, { recursive: true, force: true });
  }
  try {
    return use(root);
  } finally {
    cleanup();
  }
}

function createProfile(root: string, platform: Platform) {
  const predecessor = image(platform, "1.0.0");
  const successor = image(platform, "2.0.0");
  const inputs = {
    platform,
    arch: predecessor.arch,
    format: formats[platform],
    predecessor: predecessor.approved,
    successor: successor.approved,
  };
  const installed = join(root, "installed");
  const staged = join(root, "staged");
  const backup = join(root, "previous");
  const profile = join(root, "profile.json");
  const state = {
    journey: nonce(),
    osAccount: nonce(),
    installation: nonce(),
    account: nonce(),
    project: nonce(),
    session: nonce(),
    registration: nonce(),
    device: nonce(),
    intent: nonce(),
    queued: 1,
    completed: 0,
  };
  const save = (path: string, data: string) => writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  save(profile, JSON.stringify(state));
  function materialize(path: string, input: ReturnType<typeof image>) {
    mkdirSync(path, { mode: 0o700 });
    save(join(path, "binary.txt"), input.executable);
    save(join(path, "archive.json"), input.archive);
  }
  materialize(installed, predecessor);
  materialize(staged, successor);
  function readState(): typeof state {
    return JSON.parse(readFileSync(profile, "utf8"));
  }
  function reopen(cursor: number) {
    const archive = readFileSync(join(installed, "archive.json"), "utf8");
    const executable = readFileSync(join(installed, "binary.txt"), "utf8");
    const meta = JSON.parse(archive) as { version: string; platform: Platform; arch: string };
    const expected = meta.version === predecessor.approved.version ? predecessor : successor;
    return {
      ...expected.approved,
      ...meta,
      archive: digest(archive),
      executable: digest(executable),
      payload: payloadDigest(archive + executable),
      ...readState(),
      format: inputs.format,
      process: cursor * 2,
      owner: cursor * 2 + 1,
      cursor,
      challenge: nonce(),
      interval: nonce(),
      signed: true,
      entry: "ordinary",
      launch: "os",
      inspection: false,
      injected: false,
      nodeOptions: false,
      inspectArgs: false,
      runAsNode: false,
      shortcut: true,
      tray: true,
      keyring: true,
      enrolled: true,
      daemons: 1,
      writers: 1,
      documents: 1,
      remote: 0,
    };
  }
  function complete() {
    const saved = readState();
    if (saved.queued !== 1 || saved.completed !== 0) throw new Error("Fixture unavailable");
    writeFileSync(profile, JSON.stringify({ ...saved, queued: 0, completed: 1 }), { flag: "w", mode: 0o600 });
  }
  const before = reopen(1);
  function blocked(active = 0, writable = true, publisher = inputs.successor.publisher) {
    if (digest(readFileSync(join(staged, "archive.json"), "utf8")) !== inputs.successor.archive)
      return "transfer";
    if (publisher !== inputs.successor.publisher) return "verification";
    if (active !== 0) return "hold";
    if (!writable) return "destination";
    return null;
  }
  function transition(from: typeof before, change: boolean) {
    const event = {
      steps: ["checked", "downloaded", "held", "quit", "installed", "reopened"],
      origin: "github-stable",
      draft: false,
      delivered: true,
      hold: "held",
      running: 0,
      owner: from.owner,
      process: from.process,
      journey: from.journey,
      feed: inputs.successor.feed,
      payload: inputs.successor.payload,
      revision: inputs.successor.revision,
      interval: from.interval,
      elapsedMs: 400,
      cursor: from.cursor + 1,
    };
    if (change) {
      if (blocked()) throw new Error("Fixture unavailable");
      renameSync(installed, backup);
      renameSync(staged, installed);
    }
    complete();
    const after = reopen(from.cursor + 2);
    return { inputs, before: from, event, after };
  }
  function recover(fault: Failure) {
    // Model the interruption in this fixture alone. The retry reuses the
    // actual profile file and the measured, reopened directory.
    const deferred = join(root, "pending");
    let stage: string | null;
    let attemptedArchive: string | null = null;
    let outcome: "retained" | "rolled-back" = "retained";
    switch (fault) {
      case "interrupted": {
        const file = join(staged, "archive.json");
        const bytes = readFileSync(file, "utf8");
        writeFileSync(file, bytes.slice(0, Math.floor(bytes.length / 2)));
        stage = blocked();
        writeFileSync(file, bytes);
        break;
      }
      case "publisher": {
        const label = join(root, "source.txt");
        save(label, digest("other synthetic publisher"));
        stage = blocked(0, true, readFileSync(label, "utf8"));
        break;
      }
      case "busy":
      case "unwritable": {
        // These are policy outcomes. The unit suite exercises the application's
        // real waiting and manual paths, without changing OS permissions.
        stage = blocked(fault === "busy" ? 1 : 0, fault !== "unwritable");
        break;
      }
      case "swap": {
        stage = "swap";
        renameSync(installed, backup);
        renameSync(staged, deferred);
        try {
          renameSync(staged, installed);
          throw new Error("Missing interruption");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          renameSync(backup, installed);
          renameSync(deferred, staged);
        }
        outcome = "rolled-back";
        break;
      }
      case "restart": {
        stage = "first-restart";
        renameSync(installed, backup);
        renameSync(staged, installed);
        // The replacement is present, but first-start confirmation has
        // not arrived. Keep the prior application until this point.
        attemptedArchive = reopen(2).archive;
        if (attemptedArchive !== inputs.successor.archive) throw new Error("Fixture unavailable");
        renameSync(installed, staged);
        renameSync(backup, installed);
        outcome = "rolled-back";
        break;
      }
      default:
        throw new Error("Unknown fixture");
    }
    if (!stage) throw new Error("Missing interruption");
    const restored = reopen(3);
    const failure = {
      stage,
      attemptedArchive,
      outcome,
      active: fault === "busy" ? 1 : 0,
      journey: before.journey,
      interval: before.interval,
      process: before.process,
      owner: before.owner,
      cursor: 2,
      elapsedMs: 300,
      reopened: restored.archive === before.archive && restored.executable === before.executable,
    };
    return { fault, before, failure, retry: transition(restored, true) };
  }
  function migrate(recoverRegistration: boolean) {
    const previous = { ...before, signed: false, publisher: null, feed: null };
    renameSync(installed, backup);
    renameSync(staged, installed);
    let recovery = null;
    if (recoverRegistration) {
      // The fixture stores random correlation labels only. Keep the old
      // marker separate until the explicit owner recovery is confirmed.
      const saved = readState();
      const retired = join(root, "retired.json");
      renameSync(profile, retired);
      const approval = { account: before.account, device: before.device, registration: before.registration };
      if (
        saved.account !== approval.account ||
        saved.device !== approval.device ||
        saved.registration !== approval.registration
      )
        throw new Error("Fixture unavailable");
      save(profile, JSON.stringify({ ...saved, registration: nonce() }));
      recovery = {
        locked: true,
        approved: true,
        retired: approval.registration,
        active: readState().registration,
      };
    }
    complete();
    return {
      inputs,
      before: previous,
      after: reopen(3),
      method: "manual",
      publisherVerified: true,
      recovery,
      authorization: recoverRegistration ? "owner-recovered" : "retained",
    };
  }
  return { before, transition, recover, migrate, reopen };
}

export function upgradeFixture(platform: Platform, change = true) {
  return disposable((root) => {
    const fixture = createProfile(root, platform);
    return fixture.transition(fixture.before, change);
  });
}

export type Failure = "interrupted" | "publisher" | "busy" | "unwritable" | "swap" | "restart";
export function recoveryFixture(platform: Platform, fault: Failure) {
  return disposable((root) => createProfile(root, platform).recover(fault));
}

export function migrationFixture(recoverRegistration: boolean) {
  return disposable((root) => createProfile(root, "darwin").migrate(recoverRegistration));
}

export function manualFixture(platform: Platform, reason: "deb" | "dmg" | "unwritable") {
  return disposable((root) => {
    const fixture = createProfile(root, platform);
    const format = reason === "unwritable" ? fixture.before.format : reason;
    return {
      before: { ...fixture.before, format },
      after: { ...fixture.reopen(2), format },
      reason,
      installed: 0,
      action: "openRelease",
    };
  });
}
