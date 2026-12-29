import { describe, expect, it } from "vitest";
import { DaemonStatusPayload } from "./ipc";
import {
  NO_POOL_ACCOUNT_TEXT,
  ORG_ACCOUNT_POOL_TEXT,
  onboardingRuntimeState,
  pairingMenuItems,
  protectedRuntimeState,
  UPDATE_FOR_POOL_TEXT,
} from "./runtime-state";
import { deriveStatus, sameStatus } from "./status";

/**
 * The desktop onboarding window's runtime lines (07.18.1-14, D-12, D-13): the daemon's `accountSources` (the server's
 * answer) through a local copy of the contracts rule. A fresh Mac whose Claude Code is not signed in but the org pool
 * serves reads "Org account pool"; without `accountSources` (an older daemon) the device's own login decides as before.
 */

const claude = { id: "claude-code", installed: true, loggedIn: false, version: "2.1.337" };

describe("protected runtime startup", () => {
  it("offers first pairing only to an unpaired profile and blocks competing starts while recovering", () => {
    const states = [
      "locked",
      "weak",
      "corrupt",
      "unavailable",
      "revoked",
      "lost",
      "pending",
      "recovery",
    ] as const;
    const labels = new Set<string>();
    for (const state of states) {
      const outcome = protectedRuntimeState(state);
      expect(outcome.start).toBe(false);
      expect(outcome.pair).toBe(false);
      expect(outcome.label).toMatch(/^[A-Za-z ,.]+$/);
      labels.add(outcome.label!);
    }
    expect(labels.size).toBe(states.length);
    expect(protectedRuntimeState("unpaired")).toMatchObject({ start: true, pair: true });
    expect(protectedRuntimeState("signed")).toEqual({ start: true, pair: false, label: null });
  });

  it("starts a legacy desktop runtime in transition mode and keeps the upgrade offered, not forced", () => {
    expect(protectedRuntimeState("legacy")).toEqual({ start: true, pair: false, label: null });
    const onboard = () => {};
    expect(
      pairingMenuItems("legacy", "online", { onboard, unpair: () => {}, retry: () => {} }).map(
        (i) => i.label,
      ),
    ).toEqual(["Upgrade this device…"]);
  });
});

describe("onboardingRuntimeState", () => {
  it("the copied sentences equal the contracts constants byte for byte", () => {
    expect(ORG_ACCOUNT_POOL_TEXT).toBe("Org account pool");
    expect(UPDATE_FOR_POOL_TEXT).toBe("Update Tandem on this device to use the account pool");
    expect(NO_POOL_ACCOUNT_TEXT).toBe("No pool account is ready");
  });

  it("served by the pool: Org account pool, ok, with the version", () => {
    expect(onboardingRuntimeState(claude, { source: "pool" })).toEqual({
      tone: "ok",
      text: "Org account pool · v2.1.337",
    });
    expect(onboardingRuntimeState({ ...claude, loggedIn: true, version: null }, { source: "pool" })).toEqual({
      tone: "ok",
      text: "Org account pool",
    });
  });

  it("update needed: the update sentence, warn, signed in or not", () => {
    for (const loggedIn of [false, true])
      expect(onboardingRuntimeState({ ...claude, loggedIn }, { source: "update_needed" })).toEqual({
        tone: "warn",
        text: "Update Tandem on this device to use the account pool",
      });
  });

  it("no pool account ready: says so, warn", () => {
    expect(onboardingRuntimeState({ ...claude, loggedIn: true }, { source: "none" })).toEqual({
      tone: "warn",
      text: "No pool account is ready",
    });
  });

  it("without a source (or the device's own login) the 07.18 lines", () => {
    for (const source of [undefined, { source: "device_login" as const }]) {
      expect(onboardingRuntimeState(claude, source)).toEqual({
        tone: "warn",
        text: "Installed · sign in required",
      });
      expect(onboardingRuntimeState({ ...claude, loggedIn: true }, source)).toEqual({
        tone: "ok",
        text: "Ready · v2.1.337",
      });
      expect(onboardingRuntimeState({ ...claude, loggedIn: true, version: null }, source)).toEqual({
        tone: "ok",
        text: "Ready",
      });
    }
  });

  it("not installed wins; an unreported runtime is still being checked", () => {
    expect(onboardingRuntimeState({ ...claude, installed: false }, { source: "pool" })).toEqual({
      tone: "off",
      text: "Not installed",
    });
    expect(onboardingRuntimeState({ ...claude, installed: false }, undefined, "Installing…")).toEqual({
      tone: "warn",
      text: "Installing…",
    });
    expect(onboardingRuntimeState(undefined, { source: "pool" })).toEqual({ tone: "off", text: "Checking…" });
  });
});

describe("DaemonStatusPayload.accountSources (07.18.1-14)", () => {
  const base = { paired: true, connected: true, runtimes: [claude] };
  const fromDaemon = {
    "claude-code": { source: "pool", strategy: "failover", ready: 1 },
    codex: { source: "none", resetsAt: null },
  };

  it("carries a sandbox refusal through IPC even with a pooled account", () => {
    const report = DaemonStatusPayload.parse({
      ...base,
      runtimes: [{ ...claude, id: "codex", loggedIn: true, unavailable: "sandbox_unavailable" }],
    });
    expect(onboardingRuntimeState(report.runtimes?.[0], { source: "pool" })).toEqual({
      tone: "warn",
      text: "Codex sandbox unavailable",
    });
  });

  it("parses with and without it; keeps only the source", () => {
    expect(DaemonStatusPayload.parse(base).accountSources).toBeUndefined();
    expect(DaemonStatusPayload.parse({ ...base, accountSources: fromDaemon }).accountSources).toEqual({
      "claude-code": { source: "pool" },
      codex: { source: "none" },
    });
  });

  it("an unreadable block from another daemon is dropped, never fatal", () => {
    expect(
      DaemonStatusPayload.parse({ ...base, accountSources: { "claude-code": { source: "later" } } })
        .accountSources,
    ).toBeUndefined();
    expect(DaemonStatusPayload.parse({ ...base, accountSources: "pool" }).accountSources).toBeUndefined();
  });

  it("deriveStatus passes it through; sameStatus sees a change", () => {
    const input = { paused: false, paired: true, daemon: "running" as const };
    const before = deriveStatus({ ...input, report: DaemonStatusPayload.parse(base) });
    expect(before.accountSources).toBeUndefined();
    const after = deriveStatus({
      ...input,
      report: DaemonStatusPayload.parse({ ...base, accountSources: fromDaemon }),
    });
    expect(after.accountSources).toEqual({ "claude-code": { source: "pool" }, codex: { source: "none" } });
    expect(sameStatus(before, after)).toBe(false);
    const updateNeeded = deriveStatus({
      ...input,
      report: DaemonStatusPayload.parse({
        ...base,
        accountSources: { ...fromDaemon, "claude-code": { source: "update_needed" } },
      }),
    });
    expect(sameStatus(after, updateNeeded)).toBe(false);
    expect(
      sameStatus(
        after,
        deriveStatus({
          ...input,
          report: DaemonStatusPayload.parse({ ...base, accountSources: fromDaemon }),
        }),
      ),
    ).toBe(true);
  });
});

describe("the shell's one authenticated status", () => {
  const report = {
    paired: true,
    connected: true,
    deviceName: "Synthetic",
    projects: 2,
    runtimes: [claude],
    sessions: [{}],
    fullAccessOptIn: true,
  };
  it.each([
    ["external", "External runtime detected"],
    ["unavailable", "Runtime unavailable"],
    ["locked", "Unlock secure storage, then retry."],
    ["restarting", "Restarting runtime…"],
    ["stopped", "Runtime stopped"],
  ] as const)("immediately clears stale report fields while %s", (daemon, label) => {
    const view = deriveStatus({ paused: false, paired: true, daemon, report });
    expect(view).toMatchObject({
      label,
      state: "offline",
      deviceName: null,
      projects: 0,
      activeSessions: 0,
      runtimes: [],
      fullAccessOptIn: false,
    });
  });
  it("shows a lost proof as unavailable and never publishes private instance metadata", () => {
    const live = DaemonStatusPayload.parse({ ...report, desktopOwner: { pid: 123, instanceId: "private" } });
    const owned = deriveStatus({ paused: false, paired: true, daemon: "running", report: live });
    expect(owned.state).toBe("online");
    expect(owned).not.toHaveProperty("desktopOwner");
    const lost = deriveStatus({ paused: false, paired: true, daemon: "running", report: null });
    expect(lost).toMatchObject({
      label: "Runtime unavailable",
      state: "offline",
      deviceName: null,
      activeSessions: 0,
    });
    expect(sameStatus(owned, lost)).toBe(false);
  });
  it("retires online fields on pause and recovers only after a fresh owned status", () => {
    const paused = deriveStatus({ paused: true, paired: true, daemon: "running", report });
    expect(paused.state).toBe("paused");
    expect(paused.activeSessions).toBe(0);
    expect(deriveStatus({ paused: false, paired: true, daemon: "starting", report }).state).toBe(
      "connecting",
    );
    expect(deriveStatus({ paused: false, paired: true, daemon: "running", report }).activeSessions).toBe(1);
  });
});

describe("a computer the workspace no longer recognizes", () => {
  const actions = { onboard: () => {}, unpair: () => {}, retry: () => {} };
  const labels = (...args: Parameters<typeof pairingMenuItems>) =>
    pairingMenuItems(...args).map((i) => i.label);
  const input = { paused: false, paired: true, daemon: "running" as const };
  const report = (over: object) => DaemonStatusPayload.parse({ paired: true, connected: false, ...over });

  it("asks to pair again instead of connecting forever", () => {
    expect(deriveStatus({ ...input, report: report({ refused: true }) })).toMatchObject({
      state: "needs_pairing",
      label: "The workspace does not recognize this computer",
      paired: true,
      pairAgain: true,
    });
    expect(deriveStatus({ ...input, report: report({}) })).toMatchObject({ state: "connecting" });
    expect(deriveStatus({ ...input, report: report({}) })).not.toHaveProperty("pairAgain");
  });

  it("clears as soon as the device connects, and never shows for a paused, absent or unpaired runtime", () => {
    const refused = report({ refused: true });
    for (const status of [
      deriveStatus({ ...input, report: report({ refused: true, connected: true }) }),
      deriveStatus({ ...input, paused: true, report: refused }),
      deriveStatus({ ...input, daemon: "restarting", report: refused }),
      deriveStatus({ ...input, paired: false, report: report({ paired: false, refused: true }) }),
    ])
      expect(status).not.toHaveProperty("pairAgain");
    expect(
      DaemonStatusPayload.parse({ paired: true, connected: false, refused: "yes" }).refused,
    ).toBeUndefined();
  });

  it("offers it in the menus for a refused or a removed device only", () => {
    const again = ["Pair this computer again…", "Unpair this computer…"];
    expect(labels("signed", "needs_pairing", actions, true)).toEqual(again);
    expect(labels("revoked", "offline", actions)).toEqual(again);
    expect(labels("signed", "connecting", actions)).toEqual(["Unpair this computer…"]);
    expect(labels("locked", "offline", actions, true)).toEqual(["Retry secure storage"]);
  });

  it("names this computer's device only while it is paired", () => {
    const deviceId = "10000000-bbbb-4ccc-a000-440000000000";
    expect(deriveStatus({ ...input, deviceId, report: report({}) }).deviceId).toBe(deviceId);
    expect(
      deriveStatus({ ...input, paired: false, deviceId, report: report({ paired: false }) }),
    ).not.toHaveProperty("deviceId");
  });
});
