import { describe, expect, it } from "vitest";
import { DaemonStatusPayload } from "./ipc";
import {
  NO_POOL_ACCOUNT_TEXT,
  ORG_ACCOUNT_POOL_TEXT,
  onboardingRuntimeState,
  UPDATE_FOR_POOL_TEXT,
} from "./runtime-state";
import { deriveStatus, sameStatus } from "./status";

/**
 * The desktop onboarding window's runtime lines (07.18.1-14, D-12, D-13): the daemon's `accountSources` (the server's
 * answer) through a local copy of the contracts rule. A fresh Mac whose Claude Code is not signed in but the org pool
 * serves reads "Org account pool"; without `accountSources` (an older daemon) the device's own login decides as before.
 */

const claude = { id: "claude-code", installed: true, loggedIn: false, version: "2.1.337" };

describe("onboardingRuntimeState", () => {
  it("the copied sentences equal the contracts constants byte for byte", () => {
    expect(ORG_ACCOUNT_POOL_TEXT).toBe("Org account pool");
    expect(UPDATE_FOR_POOL_TEXT).toBe("Update OCW on this device to use the account pool");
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
        text: "Update OCW on this device to use the account pool",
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
    expect(onboardingRuntimeState(undefined, { source: "pool" })).toEqual({ tone: "off", text: "Checking…" });
  });
});

describe("DaemonStatusPayload.accountSources (07.18.1-14)", () => {
  const base = { paired: true, connected: true, runtimes: [claude] };
  const fromDaemon = {
    "claude-code": { source: "pool", strategy: "failover", ready: 1 },
    codex: { source: "none", resetsAt: null },
  };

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
