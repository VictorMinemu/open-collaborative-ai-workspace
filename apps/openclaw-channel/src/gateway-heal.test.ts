/**
 * 07.13.1.1.1 (D-03): the cell's self-heal for OpenClaw's stale agent-database owner.
 *   - The identity errors are recognised from thrown errors only (the messages of plan 04's fixture, read from the
 *     pinned image), and the streak threshold is 2 (3 when every error is the admission one).
 *   - `createGatewayHeal` restarts the gateway process only with `OCW_CELL_RESTARTABLE=1`, at most once per 15 minutes
 *     and 4 times per 24 hours (persisted in `<stateDir>/ocw-heal.json`, written before the signal), and only after the
 *     drain; anything else is refused and nothing is killed.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChannelRuntimeHealReport } from "./agent-channel-protocol.js";
import {
  ADMISSION_IDENTITY_ERROR,
  AGENT_DB_IDENTITY_ERRORS,
  createGatewayHeal,
  HEAL_RECORD_FILE,
  identityStreakThreshold,
  isAgentDbIdentityError,
} from "./gateway-heal.js";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./testing/fixtures/openclaw-2026.9.7-failure-copies.json", import.meta.url), "utf8"),
) as { identityErrors: Array<{ id: string; message: string }> };
const MESSAGES = FIXTURE.identityErrors.map((e) => e.message);
const [CREATION, BORROWER] = MESSAGES as [string, string, string];
const AGENT = "0b9c4d8e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
const MIN = 60_000;

describe("identity errors (D-03): thrown errors only, fixture messages only", () => {
  it("the module's messages are exactly the fixture's three", () => {
    expect([...AGENT_DB_IDENTITY_ERRORS].sort()).toEqual([...MESSAGES].sort());
    expect(MESSAGES).toContain(ADMISSION_IDENTITY_ERROR);
  });

  it("an Error whose message, or whose cause's message, contains one is an identity error", () => {
    for (const message of MESSAGES) {
      expect(isAgentDbIdentityError(new Error(message))).toBe(true);
      expect(isAgentDbIdentityError(new Error(`Error: ${message}`))).toBe(true);
      expect(isAgentDbIdentityError(new Error("dispatch failed", { cause: new Error(message) }))).toBe(true);
    }
  });

  it("other errors, plain strings and non-errors are not", () => {
    expect(isAgentDbIdentityError(new Error("the agent produced no visible reply"))).toBe(false);
    expect(isAgentDbIdentityError(new Error("OAuth token refresh failed for openai: invalid_grant"))).toBe(
      false,
    );
    expect(isAgentDbIdentityError(CREATION)).toBe(false);
    expect(isAgentDbIdentityError({ message: CREATION })).toBe(false);
    expect(isAgentDbIdentityError(undefined)).toBe(false);
  });

  it("the threshold is 3 when every error of the streak is the admission one, else 2", () => {
    expect(identityStreakThreshold([ADMISSION_IDENTITY_ERROR])).toBe(3);
    expect(identityStreakThreshold([ADMISSION_IDENTITY_ERROR, ADMISSION_IDENTITY_ERROR])).toBe(3);
    expect(identityStreakThreshold([CREATION])).toBe(2);
    expect(identityStreakThreshold([ADMISSION_IDENTITY_ERROR, BORROWER])).toBe(2);
  });
});

let dir: string;
let clock: number;
let kills: number;
let reports: AgentChannelRuntimeHealReport[];
let logs: string[];
let drains: number;

const drained = async () => {
  drains += 1;
};

function heal(over: { env?: Record<string, string | undefined>; report?: () => Promise<void> } = {}) {
  return createGatewayHeal({
    stateDir: dir,
    env: over.env ?? { OCW_CELL_RESTARTABLE: "1" },
    report:
      over.report ??
      (async (body) => {
        reports.push(body);
      }),
    kill: () => {
      kills += 1;
    },
    now: () => clock,
    graceMs: 0,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
}

/** Lets the kill timer (grace 0) fire. */
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ocw-heal-"));
  clock = Date.parse("2026-11-30T12:00:00.000Z");
  kills = 0;
  reports = [];
  logs = [];
  drains = 0;
});

afterEach(async () => {
  await tick(); // a test's pending kill timer fires before the next test resets the counters
  rmSync(dir, { recursive: true, force: true });
});

describe("createGatewayHeal (D-03): flag, drain, persisted limit, report, kill", () => {
  it("with the flag and no record: drains, writes ocw-heal.json (0600) before the kill, reports, restarts (tracer)", async () => {
    let recordAtKill: string | null = null;
    const h = createGatewayHeal({
      stateDir: dir,
      env: { OCW_CELL_RESTARTABLE: "1" },
      report: async (body) => {
        reports.push(body);
      },
      kill: () => {
        kills += 1;
        recordAtKill = readFileSync(path.join(dir, HEAL_RECORD_FILE), "utf8");
      },
      now: () => clock,
      graceMs: 0,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
    expect(await h.request({ agentId: AGENT, drain: drained })).toBe("restarting");
    await tick();
    expect(drains).toBe(1);
    expect(kills).toBe(1);
    expect(JSON.parse(recordAtKill ?? "{}")).toEqual({ restarts: ["2026-11-30T12:00:00.000Z"] });
    expect(statSync(path.join(dir, HEAL_RECORD_FILE)).mode & 0o777).toBe(0o600);
    expect(reports).toEqual([{ reason: "agent_db_identity", agentId: AGENT, restarting: true }]);
    expect(logs).toContain(
      `restarting the OpenClaw gateway process after repeated agent database identity errors (bot ${AGENT})`,
    );
  });

  it("10 minutes later: refused without a drain or a kill; after 15 minutes: allowed again", async () => {
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("restarting");
    await tick();
    clock += 10 * MIN;
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("refused");
    await tick();
    expect(kills).toBe(1);
    expect(drains).toBe(1);
    expect(reports.at(-1)).toEqual({ reason: "agent_db_identity", agentId: AGENT, restarting: false });
    clock += 5 * MIN;
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("restarting");
    await tick();
    expect(kills).toBe(2);
  });

  it("a fifth restart within 24 hours is refused", async () => {
    for (let i = 0; i < 4; i++) {
      expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("restarting");
      await tick();
      clock += 16 * MIN;
    }
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("refused");
    await tick();
    expect(kills).toBe(4);
    // A day after the first, one slot is free again.
    clock = Date.parse("2026-12-01T12:00:01.000Z");
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("restarting");
  });

  it("without the flag (unset, or any value but 1): always refused, never drained, never killed", async () => {
    for (const env of [{}, { OCW_CELL_RESTARTABLE: "0" }, { OCW_CELL_RESTARTABLE: "true" }]) {
      expect(await heal({ env }).request({ agentId: AGENT, drain: drained })).toBe("refused");
    }
    await tick();
    expect(kills).toBe(0);
    expect(drains).toBe(0);
  });

  it("an unreadable record (bad JSON, wrong shape) is refused and left as it is", async () => {
    for (const content of ["{not json", JSON.stringify({ restarts: "yesterday" }), JSON.stringify({})]) {
      writeFileSync(path.join(dir, HEAL_RECORD_FILE), content);
      expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("refused");
      expect(readFileSync(path.join(dir, HEAL_RECORD_FILE), "utf8")).toBe(content);
    }
    await tick();
    expect(kills).toBe(0);
  });

  it("a drain timeout is refused: no record, no kill, reported restarting: false", async () => {
    const h = heal();
    const outcome = await h.request({
      agentId: AGENT,
      drain: async () => {
        throw new Error("drain timed out");
      },
    });
    await tick();
    expect(outcome).toBe("refused");
    expect(kills).toBe(0);
    expect(() => statSync(path.join(dir, HEAL_RECORD_FILE))).toThrow();
    expect(reports).toEqual([{ reason: "agent_db_identity", agentId: AGENT, restarting: false }]);
  });

  it("refusals are reported at most once per 15 minutes", async () => {
    const h = heal({ env: {} });
    await h.request({ agentId: AGENT, drain: drained });
    clock += 5 * MIN;
    await h.request({ agentId: AGENT, drain: drained });
    expect(reports).toHaveLength(1);
    clock += 11 * MIN;
    await h.request({ agentId: AGENT, drain: drained });
    expect(reports).toHaveLength(2);
  });

  it("a failed or hanging report never blocks the restart", async () => {
    const failing = heal({
      report: async () => {
        throw new Error("POST /runtime-heal → 429");
      },
    });
    expect(await failing.request({ agentId: AGENT, drain: drained })).toBe("restarting");
    await tick();
    expect(kills).toBe(1);

    clock += 16 * MIN;
    const hanging = createGatewayHeal({
      stateDir: dir,
      env: { OCW_CELL_RESTARTABLE: "1" },
      report: () => new Promise<void>(() => undefined),
      kill: () => {
        kills += 1;
      },
      now: () => clock,
      graceMs: 0,
      reportTimeoutMs: 10,
    });
    expect(await hanging.request({ agentId: AGENT, drain: drained })).toBe("restarting");
    await tick();
    expect(kills).toBe(2);
  });

  it("concurrent requests share one drain and one outcome; later ones while restarting answer restarting without a second kill", async () => {
    const h = heal();
    let release: () => void = () => undefined;
    const slow = () =>
      new Promise<void>((r) => {
        drains += 1;
        release = r;
      });
    const first = h.request({ agentId: AGENT, drain: slow });
    const second = h.request({ agentId: "1b9c4d8e-1f2a-4b3c-8d4e-5f6a7b8c9d0e", drain: slow });
    // Release only once the drain has started (a release before it is a no-op and the test hangs; seen in CI).
    for (let i = 0; i < 200 && drains === 0; i++) await tick();
    release();
    expect(await Promise.all([first, second])).toEqual(["restarting", "restarting"]);
    expect(await h.request({ agentId: AGENT, drain: slow })).toBe("restarting");
    await tick();
    expect(drains).toBe(1);
    expect(kills).toBe(1);
    expect(reports).toHaveLength(1);
  });
});

// Review HI-03: the triggering turn is acknowledged (its seq committed, so the turns that finished after it are never
// replayed) before the signal, and only its own event is kept for one re-run by the fresh process.
describe("createGatewayHeal: acknowledged triggers, replayed once after the restart", () => {
  const frameOf = (n: number) => ({
    type: "agent.mention.v1",
    seq: n,
    data: { eventId: `evt-${n}`, seq: n, note: "x" },
  });
  const ack = () => {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it("records every restarting trigger for replay and signals only after each one acknowledged", async () => {
    const h = heal();
    const a = ack();
    const b = ack();
    expect(await h.request({ agentId: AGENT, drain: drained, replay: frameOf(2), acked: a.promise })).toBe(
      "restarting",
    );
    // A trigger joining after the decision is kept too, and its ack awaited as well.
    expect(await h.request({ agentId: AGENT, drain: drained, replay: frameOf(5), acked: b.promise })).toBe(
      "restarting",
    );
    await tick();
    expect(kills).toBe(0);
    a.resolve();
    await tick();
    expect(kills).toBe(0);
    b.resolve();
    // The record is written before the signal: on a loaded CI host one 5 ms tick may not cover the write (WR flake).
    await vi.waitFor(() => expect(kills).toBe(1), { timeout: 2_000 });
    const record = JSON.parse(readFileSync(path.join(dir, HEAL_RECORD_FILE), "utf8"));
    expect(record.restarts).toEqual(["2026-11-30T12:00:00.000Z"]);
    expect(record.replay).toEqual([frameOf(2), frameOf(5)]);
  });

  it("an acknowledgement that never comes does not hold the restart past the ack timeout", async () => {
    const h = createGatewayHeal({
      stateDir: dir,
      env: { OCW_CELL_RESTARTABLE: "1" },
      kill: () => {
        kills += 1;
      },
      now: () => clock,
      graceMs: 0,
      ackTimeoutMs: 20,
    });
    await h.request({ agentId: AGENT, drain: drained, acked: new Promise(() => undefined) });
    await tick();
    expect(kills).toBe(0);
    // The 20 ms ack timeout fires on its own timer; on a loaded CI runner a fixed 40 ms wait was not always enough.
    for (let i = 0; i < 100 && kills === 0; i++) await tick();
    expect(kills).toBe(1);
  });

  it("takeReplay hands the frames over once and keeps the restart record; a refused heal records none", async () => {
    const refused = heal({ env: {} });
    await refused.request({ agentId: AGENT, drain: drained, replay: frameOf(1) });
    expect(await refused.takeReplay()).toEqual([]);
    const h = heal();
    await h.request({ agentId: AGENT, drain: drained, replay: frameOf(2) });
    await tick();
    const fresh = heal();
    expect(await fresh.takeReplay()).toEqual([frameOf(2)]);
    expect(await fresh.takeReplay()).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(dir, HEAL_RECORD_FILE), "utf8"))).toEqual({
      restarts: ["2026-11-30T12:00:00.000Z"],
    });
  });

  it("a malformed replay list is dropped while the restart limit still holds", async () => {
    writeFileSync(
      path.join(dir, HEAL_RECORD_FILE),
      JSON.stringify({ restarts: ["2026-11-30T11:55:00.000Z"], replay: [{ type: 3 }] }),
    );
    expect(await heal().takeReplay()).toEqual([]);
    expect(await heal().request({ agentId: AGENT, drain: drained })).toBe("refused");
  });
});
