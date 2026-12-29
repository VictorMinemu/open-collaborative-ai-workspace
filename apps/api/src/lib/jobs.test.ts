import { randomUUID } from "node:crypto";
import { JOB_QUEUE_NAMES } from "@ocw/db/migrate";
import { describe, expect, it } from "vitest";
import { JOB_QUEUES, type TickQueue } from "./jobs";

it("advanced connection workers accept only their ids", () => {
  const organizationId = randomUUID();
  for (const [queue, payload] of [
    ["advanced_connection.notify_admins", { organizationId, requestId: randomUUID() }],
    ["advanced_connection.wake", { organizationId, waiterId: randomUUID(), userId: randomUUID() }],
    ["advanced_connection.expire", {}],
  ] as const) {
    expect(JOB_QUEUE_NAMES).toContain(queue);
    expect(JOB_QUEUES[queue].parse(payload)).toEqual(payload);
    expect(JOB_QUEUES[queue].safeParse({ ...payload, toolkit: "gmail" }).success).toBe(false);
  }
});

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
    expect(JOB_QUEUE_NAMES.slice(18, 20)).toEqual(["bot_task.continue", "bot_task.tick"]);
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
    expect(JOB_QUEUE_NAMES.slice(20, 25)).toEqual(KEEPALIVE);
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
    expect(JOB_QUEUE_NAMES.slice(25, 28)).toEqual(["hr.tick", "hr.month_build", "hr.notify"]);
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

  it("are in both catalogs, followed by the 07.21 onboarding queues", () => {
    expect(JOB_QUEUE_NAMES.slice(28, 31)).toEqual(TIME);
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

/**
 * Phase 07.21 (D-20, D-23, D-24, PD-04, PD-09, PD-10, PD-11; ADR-0056): the accept hook's link, the onboarding posts and
 * the receipt posts are the catalog's newest queues; the agenda and the import explanation reuse `hr.time_notify` and
 * `hr.notify` with new steps, so every 07.19 and 07.20 producer's payload still parses unchanged. Ids and closed enums
 * only (job tables live outside RLS: never an e-mail, a profile value, a note or a file name).
 */
describe("HR onboarding queues", () => {
  const ONBOARDING = ["hr.onboarding_start", "hr.onboarding_notify", "hr.receipt_notify"];

  it("are in both catalogs, followed by 07.18.1's keep-alive and 07.22's creation expiry queues", () => {
    expect(JOB_QUEUE_NAMES.slice(31, 34)).toEqual(ONBOARDING);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(ONBOARDING));
  });

  it("hr.onboarding_start carries the organization, the invitation and the new user only", () => {
    const schema = JOB_QUEUES["hr.onboarding_start"];
    const data = { organizationId: randomUUID(), invitationId: randomUUID(), userId: randomUUID() };
    expect(schema.parse(data)).toEqual(data);
    expect(schema.safeParse({ ...data, email: "person.a1@example.test" }).success).toBe(false);
    const { invitationId: _, ...noInvitation } = data;
    expect(schema.safeParse(noInvitation).success).toBe(false);
  });

  it("hr.onboarding_notify carries ids and one of four steps", () => {
    const schema = JOB_QUEUES["hr.onboarding_notify"];
    const data = {
      organizationId: randomUUID(),
      step: "invite",
      personId: randomUUID(),
      proposalId: randomUUID(),
      userId: randomUUID(),
    } as const;
    expect(schema.parse(data)).toEqual(data);
    for (const step of ["profile_ask", "profile_status", "revoke_invite"] as const) {
      expect(schema.safeParse({ ...data, step, proposalId: null, userId: null }).success, step).toBe(true);
    }
    expect(schema.safeParse({ ...data, step: "email" }).success).toBe(false);
    expect(schema.safeParse({ ...data, email: "person.a1@example.test" }).success).toBe(false);
    expect(schema.safeParse({ ...data, personId: null }).success).toBe(false);
  });

  it("hr.receipt_notify carries the payout and one of two steps", () => {
    const schema = JOB_QUEUES["hr.receipt_notify"];
    const data = { organizationId: randomUUID(), step: "ask", payoutId: randomUUID() } as const;
    expect(schema.parse(data)).toEqual(data);
    expect(schema.safeParse({ ...data, step: "problem" }).success).toBe(true);
    expect(schema.safeParse({ ...data, step: "remind" }).success).toBe(false);
    expect(schema.safeParse({ ...data, note: "Not arrived yet" }).success).toBe(false);
    const { payoutId: _, ...noPayout } = data;
    expect(schema.safeParse(noPayout).success).toBe(false);
  });

  it("hr.time_notify still takes every 07.20 payload and takes the agenda steps with their run", () => {
    const schema = JOB_QUEUES["hr.time_notify"];
    const v0720 = {
      organizationId: randomUUID(),
      step: "absence_review",
      questionId: null,
      correctionId: null,
      absenceId: randomUUID(),
    } as const;
    expect(schema.parse(v0720)).toEqual(v0720);
    const ids = {
      organizationId: v0720.organizationId,
      questionId: null,
      correctionId: null,
      absenceId: null,
    };
    for (const step of ["chase", "receipt_reminder", "raise_due"] as const) {
      const data = { ...ids, step, runId: randomUUID() };
      expect(schema.parse(data), step).toEqual(data);
      expect(schema.safeParse({ ...ids, step }).success, `${step} without a run`).toBe(false);
      expect(schema.safeParse({ ...data, runId: "not-an-id" }).success, step).toBe(false);
    }
    expect(schema.safeParse({ ...ids, step: "remind", runId: randomUUID() }).success).toBe(false);
  });

  it("hr.notify still takes every 07.19 payload and takes the import explanation with its import", () => {
    const schema = JOB_QUEUES["hr.notify"];
    const v0719 = {
      organizationId: randomUUID(),
      monthId: randomUUID(),
      routeId: randomUUID(),
      step: "payouts_direct",
      questionId: null,
    } as const;
    expect(schema.parse(v0719)).toEqual(v0719);
    const data = {
      organizationId: v0719.organizationId,
      monthId: null,
      routeId: null,
      step: "import_preview",
      questionId: null,
      importId: randomUUID(),
    } as const;
    expect(schema.parse(data)).toEqual(data);
    const { importId: _, ...noImport } = data;
    expect(schema.safeParse(noImport).success).toBe(false);
    expect(schema.safeParse({ ...data, filename: "history.xlsx" }).success).toBe(false);
  });
});

/** Phase 07.18.1 (D-03, ADR-0048): the server's own ChatGPT pool keep-alive, ids only, appended after the HR queues. */
describe("server-held ChatGPT keep-alive queues", () => {
  it("are in both catalogs, followed by 07.22's creation expiry queue", () => {
    expect(JOB_QUEUE_NAMES.slice(34, 36)).toEqual([
      "account_pool.server_chatgpt_keepalive_tick",
      "account_pool.server_chatgpt_keepalive",
    ]);
    expect(Object.keys(JOB_QUEUES)).toEqual(
      expect.arrayContaining([
        "account_pool.server_chatgpt_keepalive_tick",
        "account_pool.server_chatgpt_keepalive",
      ]),
    );
  });

  it("the tick carries nothing; a job carries the organization and account ids only", () => {
    expect(JOB_QUEUES["account_pool.server_chatgpt_keepalive_tick"].parse({})).toEqual({});
    const schema = JOB_QUEUES["account_pool.server_chatgpt_keepalive"];
    const ids = { organizationId: randomUUID(), accountId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, label: "Team Plus" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, accountId: "not-an-id" }).success).toBe(false);
  });
});

/**
 * Phase 07.22 (D-21; ADR-0058): a project creation the device never answered is failed by its expiry job, the catalog's
 * newest queue. Ids only (job tables live outside RLS: never a project name, a device name, a clone URL or a folder).
 */
describe("work project creation expiry queue", () => {
  it("is in both catalogs, followed by 07.24's notice and question queues", () => {
    expect(JOB_QUEUE_NAMES.at(36)).toBe("work_project.creation_expire");
    expect(Object.keys(JOB_QUEUES)).toContain("work_project.creation_expire");
  });

  it("carries the organization and the creation ids only", () => {
    const schema = JOB_QUEUES["work_project.creation_expire"];
    const data = { organizationId: randomUUID(), creationId: randomUUID() };
    expect(schema.parse(data)).toEqual(data);
    expect(schema.safeParse({ ...data, name: "Spring campaign" }).success).toBe(false);
    expect(schema.safeParse({ ...data, url: "https://github.com/example/repo" }).success).toBe(false);
    const { creationId: _, ...noCreation } = data;
    expect(schema.safeParse(noCreation).success).toBe(false);
    expect(schema.safeParse({ ...data, creationId: "not-a-uuid" }).success).toBe(false);
  });
});

/**
 * Phase 07.24 (D-07, D-08, D-11, D-33; ADR-0060): a snoozed notice's return, the 15-minute digest sweep, the daily
 * done-notice purge and a question's expiry, the four queues before 07.26's. Ids only (job tables live outside RLS: never a
 * notice title or body, a question, its options or an answer, a zone or a digest time).
 */
describe("notice and question queues", () => {
  const QUEUES = ["notice.unsnooze", "notice.digest", "notice.purge", "question.expire"];

  it("are the four before 07.26's, in this order, in both catalogs", () => {
    expect(JOB_QUEUE_NAMES.slice(37, 41)).toEqual(QUEUES);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(QUEUES));
  });

  it("notice.unsnooze with a title field is refused; the organization and notice ids pass", () => {
    const schema = JOB_QUEUES["notice.unsnooze"];
    const ids = { organizationId: randomUUID(), noticeId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, title: "x" }).success).toBe(false);
    expect(schema.safeParse({ ...ids, snoozedUntil: "2026-12-11T09:00:00.000Z" }).success).toBe(false);
    expect(schema.safeParse({ organizationId: ids.organizationId }).success).toBe(false);
    expect(schema.safeParse({ ...ids, noticeId: "not-an-id" }).success).toBe(false);
  });

  it("question.expire payload is {organizationId, questionId}", () => {
    const schema = JOB_QUEUES["question.expire"];
    const ids = { organizationId: randomUUID(), questionId: randomUUID() };
    expect(schema.parse(ids)).toEqual(ids);
    expect(schema.safeParse({ ...ids, question: "Which day suits you?" }).success).toBe(false);
    expect(schema.safeParse({ ...ids, userId: randomUUID() }).success).toBe(false);
    const { questionId: _, ...noQuestion } = ids;
    expect(schema.safeParse(noQuestion).success).toBe(false);
    expect(schema.safeParse({ ...ids, questionId: "not-an-id" }).success).toBe(false);
  });

  it("notice.digest and notice.purge accept only {} and are cron tick queues", () => {
    for (const queue of ["notice.digest", "notice.purge"] as const) {
      const schema = JOB_QUEUES[queue];
      expect(schema.parse({})).toEqual({});
      expect(schema.safeParse({ organizationId: randomUUID() }).success, queue).toBe(false);
      expect(schema.safeParse({ userId: randomUUID() }).success, queue).toBe(false);
    }
    const ticks: TickQueue[] = ["notice.digest", "notice.purge"];
    expect(ticks).toHaveLength(2);
  });
});

/**
 * Phase 07.26 (D-02, D-03, D-19, D-27, D-28): the interview's first turn and idle sweep, the import parse, review turn
 * and sweep, the proposal discovery, approval follow-up and expiry, the eight queues before 07.27's. Ids only (job tables
 * live outside RLS: never a name, a URL, a note, a locale, a file name or text); the owner's id rides along where the
 * handler must enter the owner's own tenant transaction (the owner-only tables).
 */
describe("bootstrap and connect queues (07.26)", () => {
  const QUEUES = [
    "agent.onboarding_start",
    "onboarding.sweep",
    "assistant_import.parse",
    "assistant_import.turn",
    "assistant_import.sweep",
    "connector_proposal.discover",
    "connector_proposal.approved",
    "connector_proposal.expire",
  ];

  it("are the eight before 07.27's, in this order, in both catalogs", () => {
    expect(JOB_QUEUE_NAMES.slice(41, 49)).toEqual(QUEUES);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining(QUEUES));
    expect(Object.keys(JOB_QUEUES).sort()).toEqual([...JOB_QUEUE_NAMES].sort());
  });

  it("payloads are ids only", () => {
    const refusesExtra = (
      schema: (typeof JOB_QUEUES)[keyof typeof JOB_QUEUES],
      ids: Record<string, string>,
      extra: Record<string, unknown>,
    ) => {
      for (const [key, value] of Object.entries(extra)) {
        expect(schema.safeParse({ ...ids, [key]: value }).success, key).toBe(false);
      }
      for (const key of Object.keys(ids)) {
        expect(schema.safeParse({ ...ids, [key]: "not-a-uuid" }).success, `${key} not a uuid`).toBe(false);
        const { [key]: _, ...missing } = ids;
        expect(schema.safeParse(missing).success, `${key} missing`).toBe(false);
      }
    };

    const onboarding = { organizationId: randomUUID(), onboardingId: randomUUID(), userId: randomUUID() };
    expect(JOB_QUEUES["agent.onboarding_start"].parse(onboarding)).toEqual(onboarding);
    refusesExtra(JOB_QUEUES["agent.onboarding_start"], onboarding, {
      locale: "es-ES",
      agentName: "Nova",
      text: "Hi, I am Nova",
      runs: 2,
    });

    for (const queue of ["assistant_import.parse", "assistant_import.turn"] as const) {
      const ids = { organizationId: randomUUID(), userId: randomUUID(), importId: randomUUID() };
      expect(JOB_QUEUES[queue].parse(ids), queue).toEqual(ids);
      refusesExtra(JOB_QUEUES[queue], ids, {
        filename: "conversations.json",
        source: "chatgpt",
        path: "imported/chatgpt/2026-12-11/memory.md",
      });
    }

    for (const queue of ["connector_proposal.discover", "connector_proposal.approved"] as const) {
      const ids = { organizationId: randomUUID(), proposalId: randomUUID() };
      expect(JOB_QUEUES[queue].parse(ids), queue).toEqual(ids);
      refusesExtra(JOB_QUEUES[queue], ids, {
        url: "https://mcp.holded.example/mcp",
        note: "We invoice with Holded",
        host: "mcp.holded.example",
        userId: randomUUID(),
      });
    }
  });

  it("the three sweeps accept only {} and are cron tick queues", () => {
    for (const queue of [
      "onboarding.sweep",
      "assistant_import.sweep",
      "connector_proposal.expire",
    ] as const) {
      const schema = JOB_QUEUES[queue];
      expect(schema.parse({})).toEqual({});
      expect(schema.safeParse({ organizationId: randomUUID() }).success, queue).toBe(false);
      expect(schema.safeParse({ proposalId: randomUUID() }).success, queue).toBe(false);
    }
    const ticks: TickQueue[] = ["onboarding.sweep", "assistant_import.sweep", "connector_proposal.expire"];
    expect(ticks).toHaveLength(3);
  });
});

/**
 * Phase 07.27 (D-36, D-38, D-46): the skill import parse, the share-offer and required-rule fan-outs, the object sweep
 * and the review expiry, the catalog's newest queues. Ids only (job tables live outside RLS: never a skill name, title,
 * URL, path or file text); none is a global cron tick (each payload names its organization).
 */
describe("skill queues (07.27)", () => {
  const QUEUES = [
    "skill_import.parse",
    "skill_offer.fanout",
    "skill_required.fanout",
    "skill_object.sweep",
    "skill_review.expire",
  ] as const;
  const SKILL_EXTRA = {
    name: "supplier-emails",
    title: "Supplier emails",
    url: "https://git.example/skills.git",
    path: "scripts/send.py",
  };
  const refusesExtra = (
    schema: (typeof JOB_QUEUES)[keyof typeof JOB_QUEUES],
    ids: Record<string, string>,
    required: string[],
  ) => {
    for (const [key, value] of Object.entries(SKILL_EXTRA)) {
      expect(schema.safeParse({ ...ids, [key]: value }).success, key).toBe(false);
    }
    for (const key of Object.keys(ids)) {
      expect(schema.safeParse({ ...ids, [key]: "not-a-uuid" }).success, `${key} not a uuid`).toBe(false);
    }
    for (const key of required) {
      const { [key]: _, ...missing } = ids;
      expect(schema.safeParse(missing).success, `${key} missing`).toBe(false);
    }
  };

  it("skill_import.parse, skill_offer.fanout, skill_required.fanout, skill_object.sweep and skill_review.expire are in JOB_QUEUES and JOB_QUEUE_NAMES with id-only payload schemas", () => {
    expect(JOB_QUEUE_NAMES.slice(49, 54)).toEqual(QUEUES);
    expect(Object.keys(JOB_QUEUES)).toEqual(expect.arrayContaining([...QUEUES]));
    expect(Object.keys(JOB_QUEUES).sort()).toEqual([...JOB_QUEUE_NAMES].sort());

    const parse = { organizationId: randomUUID(), importId: randomUUID(), ownerUserId: randomUUID() };
    expect(JOB_QUEUES["skill_import.parse"].parse(parse)).toEqual(parse);
    refusesExtra(JOB_QUEUES["skill_import.parse"], parse, Object.keys(parse));

    const offer = { organizationId: randomUUID(), shareId: randomUUID() };
    expect(JOB_QUEUES["skill_offer.fanout"].parse(offer)).toEqual(offer);
    refusesExtra(JOB_QUEUES["skill_offer.fanout"], offer, Object.keys(offer));

    const required = { organizationId: randomUUID(), installId: randomUUID() };
    expect(JOB_QUEUES["skill_required.fanout"].parse(required)).toEqual(required);
    refusesExtra(JOB_QUEUES["skill_required.fanout"], required, Object.keys(required));

    // The object sweep runs for one skill (after a delete) or organization-wide (no skillId).
    const sweep = { organizationId: randomUUID(), skillId: randomUUID() };
    expect(JOB_QUEUES["skill_object.sweep"].parse(sweep)).toEqual(sweep);
    const orgWide = { organizationId: sweep.organizationId };
    expect(JOB_QUEUES["skill_object.sweep"].parse(orgWide)).toEqual(orgWide);
    refusesExtra(JOB_QUEUES["skill_object.sweep"], sweep, ["organizationId"]);

    const expire = { organizationId: randomUUID() };
    expect(JOB_QUEUES["skill_review.expire"].parse(expire)).toEqual(expire);
    refusesExtra(JOB_QUEUES["skill_review.expire"], expire, ["organizationId"]);
    expect(JOB_QUEUES["skill_review.expire"].safeParse({ ...expire, reviewId: randomUUID() }).success).toBe(
      false,
    );
    expect(JOB_QUEUES["skill_review.expire"].safeParse({}).success).toBe(false);
  });
});

describe("approval notification queues", () => {
  it("keeps the migrator and API in order and accepts only the routing ids", () => {
    expect(Object.keys(JOB_QUEUES)).toEqual([...JOB_QUEUE_NAMES]);
    const organizationId = randomUUID();
    const push = { organizationId, userId: randomUUID(), noticeId: randomUUID() };
    const expiry = { organizationId, approvalId: randomUUID() };
    expect(JOB_QUEUES["approval.push"].parse(push)).toEqual(push);
    expect(JOB_QUEUES["approval.expire"].parse(expiry)).toEqual(expiry);
    for (const unexpected of [
      { title: "text" },
      { waiting: true },
      { endpoint: "https://example.test" },
      { approvalId: "invalid" },
    ]) {
      expect(JOB_QUEUES["approval.push"].safeParse({ ...push, ...unexpected }).success).toBe(false);
      expect(JOB_QUEUES["approval.expire"].safeParse({ ...expiry, ...unexpected }).success).toBe(false);
    }
  });
});

it("schedules device reconciliation by tenant, device and owner only", () => {
  const ids = { organizationId: randomUUID(), deviceId: randomUUID(), ownerUserId: randomUUID() };
  const queue = "device.reconcile_sessions";
  expect(JOB_QUEUE_NAMES).toContain(queue);
  expect(JOB_QUEUES[queue].parse(ids)).toEqual(ids);
  for (const item of [
    { ...ids, ownerUserId: undefined },
    { ...ids, connectionId: randomUUID() },
    { ...ids, status: "offline" },
  ])
    expect(JOB_QUEUES[queue].safeParse(item).success).toBe(false);
});

it.each<TickQueue>(["bot_chat_queue.sweep", "agent_turn.lost_sweep", "agent_chat.title_sweep"])(
  "%s is an empty global tick",
  (name) => {
    expect(JOB_QUEUE_NAMES).toContain(name);
    expect(JOB_QUEUES[name].parse({})).toEqual({});
    expect(JOB_QUEUES[name].safeParse({ body: "private" }).success).toBe(false);
  },
);

it("accepts only IDs for scratch expiration, empty payloads for global sweeps", () => {
  for (const name of [
    "file_rendition.sweep",
    "work_session.scratch_scan",
    "work_session.approval_scan",
    "work_session.pause_scan",
    "work_session.archive_scan",
  ] as const) {
    expect(JOB_QUEUE_NAMES).toContain(name);
    expect(JOB_QUEUES[name].safeParse({ path: "unsafe" }).success).toBe(false);
  }
  const expiration = { organizationId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID() };
  expect(JOB_QUEUES["work_session.scratch_expire"].parse(expiration)).toEqual(expiration);
  expect(
    JOB_QUEUES["work_session.scratch_expire"].safeParse({ ...expiration, name: "private" }).success,
  ).toBe(false);
});

it("appends strict memory review jobs and never trusts an owner supplied for a completion", () => {
  const names = ["memory_growth.tick", "memory_growth.run", "memory_growth.completed"] as const;
  expect(JOB_QUEUE_NAMES.slice(60, 63)).toEqual(names);
  expect(Object.keys(JOB_QUEUES).slice(60, 63)).toEqual(names);
  const [tick, run, done] = names.map((name) => JOB_QUEUES[name]);
  const organizationId = randomUUID(),
    ownerUserId = randomUUID();
  const review = { organizationId, ownerUserId, agentId: randomUUID(), runId: randomUUID() };
  const receipt = { organizationId, workSessionId: randomUUID(), receiptId: randomUUID() };
  for (const [schema, fields] of [
    [tick!, {}],
    [run!, review],
    [done!, receipt],
  ] as const) {
    expect(schema.parse(fields)).toEqual(fields);
    for (const key of ["text", "prompt", "path", "name", "unknown"])
      expect(schema.safeParse({ ...fields, [key]: "forbidden" }).success).toBe(false);
  }
  expect(done!.safeParse({ ...receipt, ownerUserId }).success).toBe(false);
  expect(run!.safeParse({ ...review, runId: "unknown" }).success).toBe(false);
  const scheduled: TickQueue = "memory_growth.tick";
  expect(scheduled).toBe(names[0]);
});

describe("private messaging queues", () => {
  it("keeps the API and database queues in the same order, with private delivery after background work", () => {
    expect(Object.keys(JOB_QUEUES)).toEqual(JOB_QUEUE_NAMES);
    expect(JOB_QUEUE_NAMES.slice(68, 71)).toEqual([
      "messaging.tick",
      "messaging.maintain",
      "messaging.deliver",
    ]);
  });
  it("accepts opaque ids and rejects payloads, peers and credentials", () => {
    const id = "06f88ec5-32c5-45bf-b35f-b99a28ca973f";
    for (const [queue, payload] of [
      ["messaging.tick", {}],
      ["messaging.maintain", { organizationId: id, linkId: id }],
      ["messaging.deliver", { organizationId: id, outboxId: id }],
    ] as const) {
      expect(JOB_QUEUE_NAMES).toContain(queue);
      expect(JOB_QUEUES[queue].parse(payload)).toEqual(payload);
      for (const name of ["text", "peer", "token", "qr", "model", "url"])
        expect(JOB_QUEUES[queue].safeParse({ ...payload, [name]: id }).success).toBe(false);
    }
  });
});

it("moves a request between two people by ids and a step only, never by its text (ADR-0151)", () => {
  const ids = {
    organizationId: "0190b000-0000-7000-8000-000000000001",
    requestId: "0190b000-0000-7000-8000-000000000002",
    userId: "0190b000-0000-7000-8000-000000000003",
  };
  const schema = JOB_QUEUES["person_request.step"];
  expect(JOB_QUEUE_NAMES).toContain("person_request.step");
  for (const step of ["deliver", "run", "watch", "sync", "return"])
    expect(schema.safeParse({ ...ids, step, run: 1 }).success).toBe(true);
  expect(schema.safeParse({ ...ids, step: "answer", run: 1 }).success).toBe(false);
  expect(schema.safeParse({ ...ids, step: "run", run: 1, message: "hola" }).success).toBe(false);
});

it("appends the child session answers, by ids only (ADR-0158)", () => {
  expect(JOB_QUEUE_NAMES).toContain("work_session.child_result");
  const ids = { organizationId: randomUUID(), workSessionId: randomUUID() };
  const schema = JOB_QUEUES["work_session.child_result"];
  expect(schema.parse(ids)).toEqual(ids);
  expect(schema.safeParse({ ...ids, answer: "forbidden" }).success).toBe(false);
});
