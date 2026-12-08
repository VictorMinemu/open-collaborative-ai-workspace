import { randomUUID } from "node:crypto";
import { JOB_QUEUE_NAMES } from "@ocw/db/migrate";
import { describe, expect, it } from "vitest";
import { JOB_QUEUES, type TickQueue } from "./jobs";

/**
 * Phase 07.16 (D-09, PD-16, ADR-0028): the bot session wake queue is in the migrator's catalog and the API's, with an
 * ids-only payload (job tables live outside RLS: never a prompt, an output or a title).
 */
describe("work_session.bot_sync queue", () => {
  it("is in the migrator's catalog (07.17 appended automation.item after it)", () => {
    expect(JOB_QUEUE_NAMES).toContain("work_session.bot_sync");
  });

  it("carries the organization and session ids only", () => {
    const schema = JOB_QUEUES["work_session.bot_sync"];
    const ids = { organizationId: randomUUID(), workSessionId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, text: "Done: all tests pass" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, workSessionId: "not-an-id" }).success).toBe(false);
  });
});

/**
 * Phase 07.17 (D-04, PD-09, ADR-0028): one opened item's own bot turn is an ids-only job. The item row holds the rest;
 * the external key, its title and its body never enter a job (job tables live outside RLS).
 */
describe("automation.item queue", () => {
  it("is in both catalogs (07.17.1.1.2 appended the bot task queues after it)", () => {
    expect(JOB_QUEUE_NAMES).toContain("automation.item");
    expect(Object.keys(JOB_QUEUES)).toContain("automation.item");
  });

  it("carries the organization and item ids only", () => {
    const schema = JOB_QUEUES["automation.item"];
    const ids = { organizationId: randomUUID(), itemId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, externalKey: "SO-1001" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, itemId: "not-an-id" }).success).toBe(false);
  });
});

/**
 * Phase 07.17.1.1.2 (D-02, D-03, PD-06, ADR-0042): a long task's next turn and the minute tick that finds lost wakes are
 * ids-only jobs. The task row holds the goal, progress and wait; none of it ever enters a job (job tables live outside
 * RLS).
 */
describe("bot task queues", () => {
  it("are in both catalogs (the keep-alive, HR and HR time queues follow them)", () => {
    expect(JOB_QUEUE_NAMES.slice(-13, -11)).toEqual(["bot_task.continue", "bot_task.tick"]);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(["bot_task.continue", "bot_task.tick"]));
  });

  it("bot_task.continue carries the organization and task ids only", () => {
    const schema = JOB_QUEUES["bot_task.continue"];
    const ids = { organizationId: randomUUID(), taskId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, goal: "Read the knowledge pack" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, taskId: "not-an-id" }).success).toBe(false);
  });

  it("bot_task.tick carries nothing", () => {
    const schema = JOB_QUEUES["bot_task.tick"];
    expect(schema.parse({})).toEqual({});
    expect(schema.safeParse({ taskId: randomUUID() }).success).toBe(false);
  });
});

/**
 * Phase 07.13.1.1.1 (D-06, D-07, D-09; ADR-0048): the pool and per-member ChatGPT keep-alive are ids-only jobs. Never a
 * label, a profile id, a token or an e-mail (job tables live outside RLS).
 */
describe("keep-alive queues", () => {
  const KEEPALIVE = [
    "account_pool.keepalive_tick",
    "account_pool.keepalive",
    "account_pool.daily",
    "chatgpt_plan.keepalive_tick",
    "chatgpt_plan.keepalive",
  ];

  it("are in both catalogs (07.19 appended the HR queues after them, 07.20 the HR time queues after those)", () => {
    expect(JOB_QUEUE_NAMES.slice(-11, -6)).toEqual(KEEPALIVE);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(KEEPALIVE));
  });

  it("the three ticks carry nothing", () => {
    for (const q of [
      "account_pool.keepalive_tick",
      "account_pool.daily",
      "chatgpt_plan.keepalive_tick",
    ] as const) {
      expect(JOB_QUEUES[q].parse({})).toEqual({});
      expect(JOB_QUEUES[q].safeParse({ organizationId: randomUUID() }).success, q).toBe(false);
    }
  });

  it("account_pool.keepalive carries the organization id only", () => {
    const schema = JOB_QUEUES["account_pool.keepalive"];
    const ids = { organizationId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, profileIds: ["openai:pool-1"] }).success).toBe(false);
    expect(schema.safeParse({ organizationId: "not-an-id" }).success).toBe(false);
  });

  it("chatgpt_plan.keepalive carries the organization, member and credential ids only", () => {
    const schema = JOB_QUEUES["chatgpt_plan.keepalive"];
    const ids = { organizationId: randomUUID(), userId: randomUUID(), credentialId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    const { credentialId: _, ...noCredential } = ids;
    expect(schema.safeParse(noCredential).success).toBe(false);
    expect(schema.safeParse({ ...ids, email: "ana@example.com" }).success).toBe(false);
    expect(schema.safeParse({ ...ids, credentialId: "not-an-id" }).success).toBe(false);
  });
});

/**
 * Phase 07.19 (D-28, PD-10, PD-11; ADR-0054): the HR minute tick, the month build and the proactive HR post are the
 * catalog's newest queues, ids and closed enums only (job tables live outside RLS: never a name, an amount or a rate).
 */
describe("HR queues", () => {
  it("are in both catalogs, followed by the 07.20 HR time queues", () => {
    expect(JOB_QUEUE_NAMES.slice(-6, -3)).toEqual(["hr.tick", "hr.month_build", "hr.notify"]);
    expect(Object.keys(JOB_QUEUES)).toEqual(
      expect.arrayContaining(["hr.tick", "hr.month_build", "hr.notify"]),
    );
  });

  it("hr.tick carries nothing", () => {
    expect(JOB_QUEUES["hr.tick"].parse({})).toEqual({});
    expect(JOB_QUEUES["hr.tick"].safeParse({ organizationId: randomUUID() }).success).toBe(false);
  });

  it("hr.month_build carries the organization and month ids only", () => {
    const schema = JOB_QUEUES["hr.month_build"];
    const ids = { organizationId: randomUUID(), monthId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, period: "2026-11" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, monthId: "not-an-id" }).success).toBe(false);
  });

  it("hr.notify carries ids and one of four steps", () => {
    const schema = JOB_QUEUES["hr.notify"];
    const data = {
      organizationId: randomUUID(),
      monthId: randomUUID(),
      routeId: randomUUID(),
      step: "funding_send",
      questionId: null,
    } as const;
    expect(schema.parse(data)).toEqual(data);
    for (const step of ["intermediary", "payouts_direct", "question"] as const) {
      expect(schema.safeParse({ ...data, step }).success, step).toBe(true);
    }
    expect(
      schema.parse({ ...data, routeId: null, step: "question", questionId: data.monthId }),
    ).toMatchObject({
      routeId: null,
    });
    expect(schema.safeParse({ ...data, step: "payouts" }).success).toBe(false);
    expect(schema.safeParse({ ...data, amountMinor: 100000 }).success).toBe(false);
    const { questionId: _, ...noQuestion } = data;
    expect(schema.safeParse(noQuestion).success).toBe(false);
  });
});

/**
 * Phase 07.20 (D-26, D-40, PD-20, PD-21; ADR-0055): the 15-minute time tick, one proactive time post and one time-fact
 * change are the catalog's newest queues, ids, closed enums and dates only (job tables live outside RLS: never a time,
 * a reason, a note or a name).
 */
describe("HR time queues", () => {
  const TIME = ["hr.time_tick", "hr.time_notify", "hr.time_changed"];

  it("are the catalog's newest queues, in both catalogs", () => {
    expect(JOB_QUEUE_NAMES.slice(-3)).toEqual(TIME);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(TIME));
  });

  it("hr.time_tick is a global tick and carries nothing", () => {
    const tick: TickQueue = "hr.time_tick";
    expect(tick).toBe("hr.time_tick");
    expect(JOB_QUEUES["hr.time_tick"].parse({})).toEqual({});
    expect(JOB_QUEUES["hr.time_tick"].safeParse({ organizationId: randomUUID() }).success).toBe(false);
  });

  it("hr.time_notify carries ids and one of the nine steps", () => {
    const schema = JOB_QUEUES["hr.time_notify"];
    const data = {
      organizationId: randomUUID(),
      step: "unclosed_day",
      questionId: randomUUID(),
      correctionId: null,
      absenceId: null,
    } as const;
    expect(schema.parse(data)).toEqual(data);
    for (const step of [
      "correction_review",
      "time_corrected",
      "absence_review",
      "absence_decided",
      "unclosed_day",
      "presence",
      "managers_unclosed",
      "anomaly_digest",
      "absence_policy",
    ] as const) {
      expect(schema.safeParse({ ...data, step }).success, step).toBe(true);
    }
    expect(schema.safeParse({ ...data, step: "email" }).success).toBe(false);
    expect(schema.safeParse({ ...data, reason: "Forgot to clock out" }).success).toBe(false);
    expect(schema.safeParse({ ...data, correctionId: "not-an-id" }).success).toBe(false);
    const { absenceId: _, ...noAbsence } = data;
    expect(schema.safeParse(noAbsence).success).toBe(false);
  });

  it("hr.time_changed carries the person and a forward date range of at most 400 days", () => {
    const schema = JOB_QUEUES["hr.time_changed"];
    const data = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      from: "2026-12-01",
      to: "2026-12-31",
    };
    expect(schema.parse(data)).toEqual(data);
    expect(schema.safeParse({ ...data, to: "2026-12-01" }).success).toBe(true);
    expect(schema.safeParse({ ...data, to: "2026-11-30" }).success).toBe(false);
    expect(schema.safeParse({ ...data, from: "2026-01-01", to: "2027-02-04" }).success).toBe(true);
    expect(schema.safeParse({ ...data, from: "2026-01-01", to: "2027-02-06" }).success).toBe(false);
    expect(schema.safeParse({ ...data, from: "2026-13-01" }).success).toBe(false);
    expect(schema.safeParse({ ...data, minutes: 480 }).success).toBe(false);
  });
});
