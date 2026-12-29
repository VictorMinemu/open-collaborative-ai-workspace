import { describe, expect, it } from "vitest";
import {
  AgentChannelNotice,
  AgentChannelNoticeResponse,
  composeNoticeTitle,
  MUTABLE_NOTICE_KINDS,
  MutableNoticeKind,
  NOTICE_KINDS,
  NOTICE_LIMITS,
  NOTICE_SENTENCES,
  Notice,
  NoticeClearAllResult,
  NoticeCount,
  NoticeCreatedEvent,
  NoticeKind,
  NoticeLink,
  NoticeList,
  NoticeMuteRequest,
  NoticePreferences,
  NoticePreferencesUpdate,
  NoticeRefusal,
  NoticeStateUpdate,
  NoticesClearedEvent,
  NoticeTab,
  NoticeUpdatedEvent,
  WorkSessionFollowEvent,
  WorkSessionFollowSource,
  workSessionFollowKey,
} from "./notices";

const ID = "6f1c3b8e-2d4a-4b7c-9e1f-0a2b3c4d5e6f";
const ID2 = "0190f8a4-1b2c-7d3e-8f40-5a6b7c8d9e0f";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

const notice = (over: Record<string, unknown> = {}) => ({
  id: ID,
  kind: "agent.notice",
  source: "agent",
  agentId: ID2,
  title: "Note from Nova",
  body: "The supplier answered.",
  link: { kind: "conversation", conversationId: ID2 },
  state: "open",
  silent: false,
  snoozedUntil: null,
  seenAt: null,
  doneAt: null,
  createdAt: "2026-12-10T09:00:00.000Z",
  ...over,
});

const COMPOSABLE = NoticeKind.options;

describe("notice kinds (D-06, D-07, UI-SPEC § 6.7)", () => {
  it("the follow notice is composable, mutable and digestible on install and upgrade", () => {
    const kind = "work_session.follow";
    expect(NoticeKind.options.slice(-5, -2)).toEqual(["meeting.due", "usage.budget", kind]);
    expect(MUTABLE_NOTICE_KINDS.at(-2)).toBe(kind);
    expect(NOTICE_KINDS[kind]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Followed sessions",
    });
    const title = composeNoticeTitle(kind, { name: "Hidden", title: "Secret", person: "Other" });
    expect(title).toBe("A session you follow has an update");
    const item = notice({
      kind,
      source: "system",
      title,
      agentId: null,
      body: null,
      link: { kind: "work_session", sessionId: ID },
    });
    expect(Notice.parse(item)).toEqual(item);
    for (const invalid of [
      { source: "agent" },
      { body: "Private" },
      { title: "Private" },
      { agentId: ID2 },
      { link: null },
      { link: { kind: "work_approval", sessionId: ID } },
    ])
      expect(Notice.safeParse({ ...item, ...invalid }).success).toBe(false);
  });

  it("binds only six typed follow events to the occurrence, session, recipient and subscription epoch", () => {
    expect(WorkSessionFollowEvent.options).toEqual([
      "waiting_approval",
      "task_completed",
      "task_failed",
      "mention",
      "prompt_completed",
      "device_disconnected",
    ]);
    const source = { sessionId: ID, userId: ID2, sourceId: ID2, epoch: ID, event: "mention" } as const;
    expect(WorkSessionFollowSource.parse(source)).toEqual(source);
    expect(workSessionFollowKey(source)).toBe(`work_session.follow:mention:${ID2}:${ID}`);
    for (const bad of [
      { event: "raw" },
      { sourceId: "id" },
      { sessionId: null },
      { userId: "" },
      { epoch: 0 },
      { body: "private" },
    ])
      expect(WorkSessionFollowSource.safeParse({ ...source, ...bad }).success).toBe(false);
  });

  it("lists the kinds of the closed list, each with its source, flags and mute label", () => {
    // 07.26 appended five, 07.27 four (the skill kinds, CD-5).
    expect(NoticeKind.options).toHaveLength(31);
    // ADR-0154: someone waits for the owner of a device, so it is neither muted nor held for the digest.
    expect(NOTICE_KINDS["work_session.host_request"]).toEqual({
      source: "system",
      mutable: false,
      digestible: false,
      label: "Session requests",
    });
    const advanced = "connections.advanced_requested";
    expect(MUTABLE_NOTICE_KINDS.at(-1)).toBe(advanced);
    expect(NOTICE_KINDS[advanced]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Advanced connections",
    });
    expect(composeNoticeTitle(advanced, { person: "Ana" })).toBe("Ana is waiting for advanced connections");
    expect(NoticeLink.parse({ kind: "advanced_connections" })).toEqual({ kind: "advanced_connections" });
    expect(NoticeLink.safeParse({ kind: "advanced_connections", id: ID }).success).toBe(false);
    expect(NOTICE_KINDS["messaging.assigned"]).toMatchObject({
      source: "system",
      mutable: true,
      digestible: true,
    });
    expect(NOTICE_KINDS["approval.waiting"]).toMatchObject({ mutable: false, digestible: false });
    expect(Object.keys(NOTICE_KINDS).sort()).toEqual([...NoticeKind.options].sort());
    expect(NOTICE_KINDS["agent.notice"]).toEqual({
      source: "agent",
      mutable: true,
      digestible: true,
      label: "Notes from agents",
    });
    expect(NOTICE_KINDS.reminder).toEqual({
      source: "reminder",
      mutable: false,
      digestible: false,
      label: "Reminders",
    });
    expect(NOTICE_KINDS["system.agent_chat_opened"].source).toBe("system");
    expect(NOTICE_KINDS["system.agent_chat_opened"].mutable).toBe(true);
    for (const kind of NoticeKind.options) {
      expect(NOTICE_KINDS[kind].label.length).toBeGreaterThan(0);
      // A digestible kind is always mutable (07.26 § 7.6 adds mutable kinds that always arrive live).
      if (NOTICE_KINDS[kind].digestible) expect(NOTICE_KINDS[kind].mutable, kind).toBe(true);
    }
  });

  it("the five 07.26 kinds are mutable with the § 7.6 labels; connector.proposed, connector.expired and onboarding.paused are digestible, connector.approved and connector.rejected are not", () => {
    // Appended after follow_up.due: every earlier position stays (07.27 appends after them).
    expect(NoticeKind.options.slice(13, 19)).toEqual([
      "follow_up.due",
      "onboarding.paused",
      "connector.proposed",
      "connector.approved",
      "connector.rejected",
      "connector.expired",
    ]);
    expect(NOTICE_KINDS["connector.proposed"]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Connector proposals",
    });
    for (const kind of ["connector.approved", "connector.rejected"] as const) {
      expect(NOTICE_KINDS[kind]).toEqual({
        source: "system",
        mutable: true,
        digestible: false,
        label: "Connector decisions",
      });
    }
    expect(NOTICE_KINDS["connector.expired"]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Connector decisions",
    });
    expect(NOTICE_KINDS["onboarding.paused"]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Interview reminders",
    });
    for (const kind of [
      "onboarding.paused",
      "connector.proposed",
      "connector.approved",
      "connector.rejected",
      "connector.expired",
    ]) {
      expect(MutableNoticeKind.safeParse(kind).success, kind).toBe(true);
      expect(MUTABLE_NOTICE_KINDS).toContain(kind);
    }
  });

  it("the four skill kinds are in NOTICE_KINDS with the CD-5 mute labels; skill.required and skill.review_requested are digestible, skill.offered and skill.review_decided are not", () => {
    // Appended after connector.expired (07.27, UI-SPEC § 13, CD-5, D-45, D-46).
    expect(NoticeKind.options.slice(19, 23)).toEqual([
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ]);
    // An offer carries acts (Install, Reject), so it always arrives live.
    expect(NOTICE_KINDS["skill.offered"]).toEqual({
      source: "system",
      mutable: true,
      digestible: false,
      label: "Skill offers",
    });
    expect(NOTICE_KINDS["skill.required"]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Required skills",
    });
    expect(NOTICE_KINDS["skill.review_requested"]).toEqual({
      source: "system",
      mutable: true,
      digestible: true,
      label: "Skill reviews",
    });
    expect(NOTICE_KINDS["skill.review_decided"]).toEqual({
      source: "system",
      mutable: true,
      digestible: false,
      label: "Skill reviews",
    });
    for (const kind of [
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ]) {
      expect(MutableNoticeKind.safeParse(kind).success, kind).toBe(true);
      expect(MUTABLE_NOTICE_KINDS).toContain(kind);
    }
    expect(MUTABLE_NOTICE_KINDS.slice(14, 18)).toEqual([
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ]);
  });

  it("non-mutable notices include urgent approval requests and the existing fixed kinds", () => {
    const fixed = NoticeKind.options.filter((k) => !NOTICE_KINDS[k].mutable).sort();
    expect(fixed).toEqual(
      [
        "approval.waiting",
        "digest.daily",
        "follow_up.due",
        "reminder",
        "system.account_needs_sign_in",
        "system.setup_token_expiring",
        "work_session.host_request",
      ].sort(),
    );
    // Derived from the table, never typed by hand.
    expect([...MUTABLE_NOTICE_KINDS].sort()).toEqual(
      NoticeKind.options.filter((k) => NOTICE_KINDS[k].mutable).sort(),
    );
    expect(MutableNoticeKind.safeParse("automation.paused").success).toBe(true);
    expect(MutableNoticeKind.safeParse("reminder").success).toBe(false);
    expect(MutableNoticeKind.safeParse("digest.daily").success).toBe(false);
  });

  it("follow_up.due has a fixed title and links only to an agent's follow-up", () => {
    expect(NOTICE_KINDS["follow_up.due"]).toMatchObject({
      source: "follow_up",
      // Follow-up reminders are requested directly by the owner.
      mutable: false,
      digestible: false,
    });
    expect(composeNoticeTitle("follow_up.due", { title: "NEVER_SHOW" })).toBe(
      "A follow-up needs your attention.",
    );
    const link = { kind: "follow_up", agentId: ID, id: ID2 };
    expect(NoticeLink.parse(link)).toEqual(link);
    expect(NoticeLink.safeParse({ ...link, url: "https://private.invalid/" }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "follow_up", id: ID2 }).success).toBe(false);
  });

  it("sets the limits exactly", () => {
    expect(NOTICE_LIMITS).toEqual({
      titleMax: 120,
      bodyMax: 500,
      perBotPerDay: 20,
      pageSize: 50,
      doneRetentionDays: 30,
      snoozeMaxDays: 365,
    });
    expect(NoticeTab.options).toEqual(["open", "snoozed", "done"]);
  });
});

describe("Notice (D-05, D-25)", () => {
  it("parses a notice and every link kind", () => {
    expect(Notice.parse(notice()).title).toBe("Note from Nova");
    for (const link of [
      { kind: "conversation", conversationId: ID },
      { kind: "message", conversationId: ID, messageId: ID2 },
      { kind: "automation", automationId: ID },
      { kind: "scheduled", automationId: ID, agentId: ID2 },
      { kind: "account_pool" },
    ]) {
      expect(NoticeLink.safeParse(link).success).toBe(true);
    }
    expect(Notice.safeParse(notice({ link: null, agentId: null, body: null })).success).toBe(true);
    // A link carries only its own ids.
    expect(NoticeLink.safeParse({ kind: "account_pool", conversationId: ID }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "message", conversationId: ID }).success).toBe(false);
  });

  it("the new links {kind:'connector_proposal', proposalId} and {kind:'connector', serverId} carry only their id", () => {
    const proposal = { kind: "connector_proposal", proposalId: ID };
    const connector = { kind: "connector", serverId: ID2 };
    expect(NoticeLink.parse(proposal)).toEqual(proposal);
    expect(NoticeLink.parse(connector)).toEqual(connector);
    for (const extra of [
      { conversationId: ID2 },
      { url: "https://mcp.holded.com/mcp" },
      { host: "mcp.holded.com" },
    ]) {
      expect(NoticeLink.safeParse({ ...proposal, ...extra }).success).toBe(false);
      expect(NoticeLink.safeParse({ ...connector, ...extra }).success).toBe(false);
    }
    expect(NoticeLink.safeParse({ kind: "connector_proposal", proposalId: "holded" }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "connector", serverId: "mcp.holded.com" }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "connector", proposalId: ID }).success).toBe(false);
    expect(
      Notice.safeParse(
        notice({ kind: "connector.proposed", source: "system", agentId: null, body: null, link: proposal }),
      ).success,
    ).toBe(true);
  });

  it("NoticeLink accepts {kind:'skill', skillId} and {kind:'skill_review', reviewId} (D-46) and refuses a link with a name", () => {
    const skill = { kind: "skill", skillId: ID };
    const review = { kind: "skill_review", reviewId: ID2 };
    expect(NoticeLink.parse(skill)).toEqual(skill);
    expect(NoticeLink.parse(review)).toEqual(review);
    // By stable ids only: never a name, title or path (D-58).
    for (const extra of [
      { name: "x" },
      { title: "Weekly report" },
      { path: "SKILL.md" },
      { conversationId: ID },
    ]) {
      expect(NoticeLink.safeParse({ ...skill, ...extra }).success, JSON.stringify(extra)).toBe(false);
      expect(NoticeLink.safeParse({ ...review, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(NoticeLink.safeParse({ kind: "skill", skillId: "weekly-report" }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "skill_review", reviewId: "r-1" }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "skill", reviewId: ID }).success).toBe(false);
    expect(NoticeLink.safeParse({ kind: "skill_review", skillId: ID }).success).toBe(false);
    for (const [kind, link] of [
      ["skill.offered", skill],
      ["skill.required", skill],
      ["skill.review_requested", review],
      ["skill.review_decided", skill],
    ] as const) {
      expect(
        Notice.safeParse(notice({ kind, source: "system", agentId: null, body: null, link })).success,
        kind,
      ).toBe(true);
    }
  });

  it("a title over 120 or a body over 500 is refused", () => {
    expect(Notice.safeParse(notice({ title: "t".repeat(120) })).success).toBe(true);
    expect(Notice.safeParse(notice({ title: "t".repeat(121) })).success).toBe(false);
    expect(Notice.safeParse(notice({ title: "" })).success).toBe(false);
    expect(Notice.safeParse(notice({ body: "b".repeat(500) })).success).toBe(true);
    expect(Notice.safeParse(notice({ body: "b".repeat(501) })).success).toBe(false);
  });

  it("refuses extra keys, a source that is not the kind's, and a state its timestamps contradict", () => {
    expect(Notice.safeParse(notice({ text: "x" })).success).toBe(false);
    expect(Notice.safeParse(notice({ source: "system" })).success).toBe(false);
    expect(Notice.safeParse(notice({ state: "snoozed" })).success).toBe(false);
    expect(
      Notice.safeParse(notice({ state: "snoozed", snoozedUntil: "2026-12-11T09:00:00.000Z" })).success,
    ).toBe(true);
    expect(Notice.safeParse(notice({ snoozedUntil: "2026-12-11T09:00:00.000Z" })).success).toBe(false);
    expect(Notice.safeParse(notice({ state: "done" })).success).toBe(false);
    expect(Notice.safeParse(notice({ state: "done", doneAt: "2026-12-10T10:00:00.000Z" })).success).toBe(
      true,
    );
    expect(Notice.safeParse(notice({ state: "seen", seenAt: "2026-12-10T10:00:00.000Z" })).success).toBe(
      true,
    );
  });

  it("caps a page at pageSize and counts unseen as a non-negative integer", () => {
    expect(NoticeList.safeParse({ items: [notice()], nextCursor: null }).success).toBe(true);
    expect(
      NoticeList.safeParse({ items: Array.from({ length: 51 }, () => notice()), nextCursor: "c" }).success,
    ).toBe(false);
    expect(NoticeCount.safeParse({ unseen: 0 }).success).toBe(true);
    expect(NoticeCount.safeParse({ unseen: -1 }).success).toBe(false);
    expect(NoticeCount.safeParse({ unseen: 1.5 }).success).toBe(false);
  });
});

describe("NoticeStateUpdate (D-07)", () => {
  it("a snooze in the past or more than 365 days ahead is refused", () => {
    const now = Date.now();
    const snooze = (ms: number) => NoticeStateUpdate.safeParse({ state: "snoozed", snoozedUntil: iso(ms) });
    expect(snooze(now - MINUTE).success).toBe(false);
    expect(snooze(now + 366 * DAY).success).toBe(false);
    expect(snooze(now + 60 * MINUTE).success).toBe(true);
    expect(snooze(now + 364 * DAY).success).toBe(true);
  });

  it("seen, open and done stand alone; snoozed needs its instant", () => {
    for (const state of ["seen", "open", "done"]) {
      expect(NoticeStateUpdate.safeParse({ state }).success).toBe(true);
    }
    expect(NoticeStateUpdate.safeParse({ state: "snoozed" }).success).toBe(false);
    expect(NoticeStateUpdate.safeParse({ state: "done", snoozedUntil: iso(Date.now() + DAY) }).success).toBe(
      false,
    );
    expect(NoticeStateUpdate.safeParse({ state: "archived" }).success).toBe(false);
  });
});

describe("notice preferences and mutes (D-07, D-08)", () => {
  it("lists only mutable kinds as muted and keeps the zone nullable", () => {
    const prefs = {
      digestEnabled: false,
      digestTime: "09:00",
      mutedKinds: ["automation.done"],
      timeZone: "Europe/Madrid",
    };
    expect(NoticePreferences.safeParse(prefs).success).toBe(true);
    expect(NoticePreferences.safeParse({ ...prefs, timeZone: null }).success).toBe(true);
    expect(NoticePreferences.safeParse({ ...prefs, mutedKinds: ["reminder"] }).success).toBe(false);
    expect(NoticePreferences.safeParse({ ...prefs, digestTime: "9:00" }).success).toBe(false);
    expect(NoticePreferences.safeParse({ ...prefs, timeZone: "Mars/Base" }).success).toBe(false);
  });

  it("an update changes at least one known setting", () => {
    expect(NoticePreferencesUpdate.safeParse({ digestEnabled: true }).success).toBe(true);
    expect(NoticePreferencesUpdate.safeParse({ digestTime: "18:30" }).success).toBe(true);
    expect(NoticePreferencesUpdate.safeParse({}).success).toBe(false);
    expect(NoticePreferencesUpdate.safeParse({ digestEnabled: true, mutedKinds: [] }).success).toBe(false);
    expect(NoticePreferencesUpdate.safeParse({ digestTime: "24:00" }).success).toBe(false);
  });

  it("a mute request names any kind (the route refuses the non-mutable ones with 409)", () => {
    expect(NoticeMuteRequest.safeParse({ kind: "reminder" }).success).toBe(true);
    expect(NoticeMuteRequest.safeParse({ kind: "follow_up.due" }).success).toBe(true);
    expect(NoticeMuteRequest.safeParse({ kind: "chat.message" }).success).toBe(false);
  });
});

describe("ocw_notice body (D-06, D-25)", () => {
  const body = { eventId: ID, agentId: ID2, text: "  The supplier answered.  " };

  it("trims the text and refuses empty text, text over 500 and extra keys", () => {
    expect(AgentChannelNotice.parse(body).text).toBe("The supplier answered.");
    expect(AgentChannelNotice.safeParse({ ...body, text: "   " }).success).toBe(false);
    expect(AgentChannelNotice.safeParse({ ...body, text: "x".repeat(500) }).success).toBe(true);
    expect(AgentChannelNotice.safeParse({ ...body, text: "x".repeat(501) }).success).toBe(false);
    expect(AgentChannelNotice.safeParse({ ...body, title: "Hi" }).success).toBe(false);
    expect(AgentChannelNotice.safeParse({ ...body, userId: ID }).success).toBe(false);
  });

  it("answers a notice id, null when not delivered, or one fixed sentence per refusal", () => {
    expect(AgentChannelNoticeResponse.safeParse({ ok: true, noticeId: ID, delivered: true }).success).toBe(
      true,
    );
    expect(AgentChannelNoticeResponse.safeParse({ ok: true, noticeId: null, delivered: false }).success).toBe(
      true,
    );
    // 07.24-14 (D-07): `delivered` is required, so the model always learns whether the note reached its owner.
    expect(AgentChannelNoticeResponse.safeParse({ ok: true, noticeId: ID }).success).toBe(false);
    expect(AgentChannelNoticeResponse.safeParse({ ok: true, noticeId: null }).success).toBe(false);
    expect(AgentChannelNoticeResponse.safeParse({ ok: true, noticeId: ID, delivered: "yes" }).success).toBe(
      false,
    );
    expect(
      AgentChannelNoticeResponse.safeParse({
        ok: false,
        code: "notice_cap",
        sentence: NOTICE_SENTENCES.notice_cap,
      }).success,
    ).toBe(true);
    expect(
      AgentChannelNoticeResponse.safeParse({ ok: false, code: "cap_reached", sentence: "x" }).success,
    ).toBe(false);
    expect(Object.keys(NOTICE_SENTENCES).sort()).toEqual([...NoticeRefusal.options].sort());
    for (const sentence of Object.values(NOTICE_SENTENCES)) {
      expect(sentence.length).toBeGreaterThan(0);
      expect(sentence.length).toBeLessThanOrEqual(300);
      expect(sentence).not.toMatch(/[{}]/);
    }
    expect(NOTICE_SENTENCES.notice_cap).toContain(String(NOTICE_LIMITS.perBotPerDay));
  });
});

describe("composeNoticeTitle (D-25, D-30, UI-SPEC § 6.7)", () => {
  it("builds each § 6.7 sentence from names", () => {
    expect(composeNoticeTitle("agent.notice", { agent: "Nova" })).toBe("Note from Nova");
    expect(composeNoticeTitle("automation.run_failed", { automation: "Daily sales" })).toBe(
      "«Daily sales» failed",
    );
    expect(composeNoticeTitle("automation.run_failed", { automation: "Friday call", missed: true })).toBe(
      "«Friday call» missed its time and won't run",
    );
    expect(composeNoticeTitle("automation.paused", { automation: "Daily sales" })).toBe(
      "«Daily sales» was paused after 3 failed runs",
    );
    expect(composeNoticeTitle("automation.budget_hit", { automation: "Inbox sweep" })).toBe(
      "«Inbox sweep» reached its runs for today",
    );
    expect(composeNoticeTitle("automation.model_refused", { automation: "Report" })).toBe(
      "«Report» didn't run: its model is no longer allowed",
    );
    expect(composeNoticeTitle("automation.done", { automation: "Report" })).toBe(
      "«Report» finished its last run",
    );
    expect(composeNoticeTitle("task.finished", { agent: "Nova", goal: "Compare suppliers" })).toBe(
      "Nova finished «Compare suppliers»",
    );
    expect(composeNoticeTitle("task.stopped", { agent: "Nova", goal: "Compare suppliers" })).toBe(
      "Nova stopped working on «Compare suppliers»",
    );
    expect(composeNoticeTitle("reminder", { name: "Call the bank" })).toBe("Reminder «Call the bank»");
    expect(composeNoticeTitle("system.account_needs_sign_in", { account: "chatgpt" })).toBe(
      "A ChatGPT account needs to sign in again",
    );
    expect(composeNoticeTitle("system.account_needs_sign_in", { account: "claude" })).toBe(
      "A Claude account needs to sign in again",
    );
    expect(composeNoticeTitle("system.setup_token_expiring", { days: 7 })).toBe(
      "A Claude setup token expires in 7 days",
    );
    expect(composeNoticeTitle("system.setup_token_expiring", { days: 1 })).toBe(
      "A Claude setup token expires in 1 day",
    );
    expect(
      composeNoticeTitle("system.agent_chat_opened", { agent: "Nova", title: "Supplier contract" }),
    ).toBe("Nova opened «Supplier contract»");
    expect(composeNoticeTitle("digest.daily", { count: 12 })).toBe("Daily summary: 12 notices");
    expect(composeNoticeTitle("digest.daily", { count: 1 })).toBe("Daily summary: 1 notice");
  });

  it("builds the five § 7.6 sentences (07.26)", () => {
    expect(composeNoticeTitle("connector.proposed", { person: "Ana García", host: "mcp.holded.com" })).toBe(
      "Ana García proposed a connector: mcp.holded.com",
    );
    expect(composeNoticeTitle("connector.approved", { host: "mcp.holded.com" })).toBe(
      "mcp.holded.com was added. You can connect it now.",
    );
    expect(composeNoticeTitle("connector.rejected", { host: "mcp.holded.com" })).toBe(
      "Your proposal for mcp.holded.com wasn't approved",
    );
    expect(composeNoticeTitle("connector.expired", { host: "mcp.holded.com" })).toBe(
      "Your proposal for mcp.holded.com expired without a decision",
    );
    expect(composeNoticeTitle("onboarding.paused", { agent: "Nova" })).toBe(
      "Your interview with Nova is paused",
    );
  });

  it("the 07.26 sentences fall back to Someone, a connector and your agent", () => {
    // Without a host the sentence stops at "a connector" rather than repeating it.
    expect(composeNoticeTitle("connector.proposed", {})).toBe("Someone proposed a connector");
    expect(composeNoticeTitle("connector.proposed", { person: "Ana" })).toBe("Ana proposed a connector");
    expect(composeNoticeTitle("connector.proposed", { person: "**", host: "mcp.holded.com" })).toBe(
      "Someone proposed a connector: mcp.holded.com",
    );
    expect(composeNoticeTitle("connector.approved", {})).toBe(
      "A connector was added. You can connect it now.",
    );
    expect(composeNoticeTitle("connector.rejected", { host: "\n" })).toBe(
      "Your proposal for a connector wasn't approved",
    );
    expect(composeNoticeTitle("connector.rejected", { host: "[mcp.holded.com](https://evil.example)" })).toBe(
      "Your proposal for mcp.holded.com (https://evil.example) wasn't approved",
    );
    expect(composeNoticeTitle("connector.rejected", {})).toBe(
      "Your proposal for a connector wasn't approved",
    );
    expect(composeNoticeTitle("connector.expired", {})).toBe(
      "Your proposal for a connector expired without a decision",
    );
    expect(composeNoticeTitle("onboarding.paused", {})).toBe("Your interview with your agent is paused");
  });

  it("builds the § 13 and § 6.5 skill sentences (07.27)", () => {
    expect(composeNoticeTitle("skill.offered", { person: "Ana García", title: "Weekly report" })).toBe(
      "Ana García shared «Weekly report» with you",
    );
    expect(composeNoticeTitle("skill.offered", {})).toBe("Someone shared a skill with you");
    expect(composeNoticeTitle("skill.required", { title: "Brand voice" })).toBe(
      "«Brand voice» is now required for you",
    );
    expect(composeNoticeTitle("skill.required", {})).toBe("A skill is now required for you");
    expect(
      composeNoticeTitle("skill.review_requested", { person: "Ana", title: "Weekly report", version: "v3" }),
    ).toBe("Ana asked you to review «Weekly report» v3");
    expect(composeNoticeTitle("skill.review_requested", {})).toBe("Someone asked you to review a skill");
    const decided = { title: "Weekly report", version: "v3" };
    expect(
      composeNoticeTitle("skill.review_decided", { ...decided, reviewOutcome: "published", target: "Sales" }),
    ).toBe("«Weekly report» v3 was published to Sales");
    expect(
      composeNoticeTitle("skill.review_decided", {
        ...decided,
        reviewOutcome: "stable",
        target: "the company",
      }),
    ).toBe("«Weekly report» v3 is now stable in the company");
    expect(
      composeNoticeTitle("skill.review_decided", { ...decided, reviewOutcome: "rejected", person: "Lia" }),
    ).toBe("Lia didn't approve «Weekly report» v3");
    expect(composeNoticeTitle("skill.review_decided", { ...decided, reviewOutcome: "expired" })).toBe(
      "Your review request for «Weekly report» v3 expired",
    );
    // Missing names fall back to neutral words, never to an empty slot.
    expect(composeNoticeTitle("skill.review_decided", { reviewOutcome: "published" })).toBe(
      "Your skill was published",
    );
    expect(composeNoticeTitle("skill.review_decided", { reviewOutcome: "stable" })).toBe(
      "Your skill is now stable",
    );
    expect(composeNoticeTitle("skill.review_decided", { reviewOutcome: "rejected" })).toBe(
      "A reviewer didn't approve your skill",
    );
    expect(composeNoticeTitle("skill.review_decided", { reviewOutcome: "expired" })).toBe(
      "Your review request for your skill expired",
    );
    expect(composeNoticeTitle("skill.review_decided", decided)).toBe(
      "The review of «Weekly report» v3 was decided",
    );
  });

  it("the skill sentences stay plain and within 120 chars whatever the names", () => {
    const hostile = ["**x** `y`", "[x](https://evil.example)", "a\nb", "z".repeat(300), "\u202eo\u202c"];
    for (const kind of [
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ] as const) {
      for (const outcome of ["published", "stable", "rejected", "expired", undefined] as const) {
        for (const name of hostile) {
          const title = composeNoticeTitle(kind, {
            person: name,
            title: name,
            version: name,
            target: name,
            reviewOutcome: outcome,
          });
          expect(title.length).toBeGreaterThan(0);
          expect(title.length).toBeLessThanOrEqual(NOTICE_LIMITS.titleMax);
          expect(title).not.toMatch(/[\r\n*`#[\]<>|\\_~]/);
          expect(title).not.toMatch(/\s{2,}/);
        }
      }
    }
  });

  it("falls back to a neutral phrase when a name is missing or nothing but markup", () => {
    expect(composeNoticeTitle("agent.notice", {})).toBe("Note from your agent");
    expect(composeNoticeTitle("agent.notice", { agent: "**" })).toBe("Note from your agent");
    expect(composeNoticeTitle("automation.done", {})).toBe("An automation finished its last run");
    expect(composeNoticeTitle("reminder", { name: "\n\n" })).toBe("Reminder");
    expect(composeNoticeTitle("system.account_needs_sign_in", {})).toBe("An account needs to sign in again");
  });

  it("composeNoticeTitle never returns Markdown or more than 120 chars", () => {
    const hostile = [
      "**bold** `code` # heading",
      "[x](https://evil.example)",
      "line one\nline two\r\nthree",
      "a".repeat(300),
      "_under_ ~strike~ <b>tag</b> | pipe \\ back",
      "zero\u200bwidth \u202eoverride\u202c",
    ];
    for (const kind of COMPOSABLE) {
      for (const name of hostile) {
        const title = composeNoticeTitle(kind, {
          agent: name,
          automation: name,
          goal: name,
          title: name,
          name,
          person: name,
          host: name,
          days: 7,
          count: 3,
        });
        expect(title.length).toBeGreaterThan(0);
        expect(title.length).toBeLessThanOrEqual(NOTICE_LIMITS.titleMax);
        expect(title).not.toMatch(/[\r\n*`#[\]<>|\\_~]/);
        expect(title).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/);
        expect(title).not.toMatch(/\s{2,}/);
        expect(title).toBe(title.trim());
        expect(
          Notice.safeParse(
            notice({
              kind,
              source: NOTICE_KINDS[kind].source,
              title,
              ...(kind === "work_session.follow"
                ? { agentId: null, body: null, link: { kind: "work_session", sessionId: ID } }
                : {}),
            }),
          ).success,
        ).toBe(true);
      }
    }
  });

  it("shortens the names, never the sentence, when the title would run over", () => {
    const long = "Supplier ".repeat(30);
    const title = composeNoticeTitle("task.stopped", { agent: "Nova", goal: long });
    expect(title.length).toBe(NOTICE_LIMITS.titleMax);
    expect(title.startsWith("Nova stopped working on «Supplier")).toBe(true);
    expect(title.endsWith("…»")).toBe(true);
    const both = composeNoticeTitle("system.agent_chat_opened", { agent: long, title: long });
    expect(both.length).toBeLessThanOrEqual(NOTICE_LIMITS.titleMax);
    expect(both).toContain(" opened «");
    expect(both.endsWith("…»")).toBe(true);
  });
});

describe("notice events (D-09)", () => {
  it("carry ids, kind, state, silent and count only", () => {
    expect(NoticeCreatedEvent.safeParse({ noticeId: ID, kind: "reminder", silent: false }).success).toBe(
      true,
    );
    expect(
      NoticeCreatedEvent.safeParse({ noticeId: ID, kind: "reminder", silent: false, title: "x" }).success,
    ).toBe(false);
    expect(NoticeUpdatedEvent.safeParse({ noticeId: ID, state: "done" }).success).toBe(true);
    expect(NoticeUpdatedEvent.safeParse({ noticeId: ID, state: "done", body: "x" }).success).toBe(false);
    // 07.24-36: only the unsnooze job's "back in Open" carries `returned: true` (the web toasts it again).
    expect(NoticeUpdatedEvent.safeParse({ noticeId: ID, state: "open", returned: true }).success).toBe(true);
    expect(NoticeUpdatedEvent.safeParse({ noticeId: ID, state: "open", returned: false }).success).toBe(
      false,
    );
    expect(NoticeUpdatedEvent.safeParse({ noticeId: ID, state: "done", returned: true }).success).toBe(false);
    expect(NoticesClearedEvent.safeParse({ count: 4 }).success).toBe(true);
    expect(NoticesClearedEvent.safeParse({ count: -1 }).success).toBe(false);
  });

  it("Clear all answers its count only (07.24-22)", () => {
    expect(NoticeClearAllResult.safeParse({ count: 4 }).success).toBe(true);
    expect(NoticeClearAllResult.safeParse({ count: 0 }).success).toBe(true);
    expect(NoticeClearAllResult.safeParse({ count: 1.5 }).success).toBe(false);
    expect(NoticeClearAllResult.safeParse({ count: -1 }).success).toBe(false);
  });
});

it("links a temporary folder warning only by session id", () => {
  expect(NOTICE_KINDS["work_session.scratch_expiring"].label).toBe("Temporary folders");
  expect(
    NoticeLink.safeParse({ kind: "work_session", sessionId: "0190f1a2-3b4c-7d5e-8f60-718293a4b5c6" }).success,
  ).toBe(true);
});

it("allows both owner alerts to be muted and digested", () => {
  for (const kind of ["meeting.due", "usage.budget"] as const)
    expect(NOTICE_KINDS[kind]).toMatchObject({ source: "system", mutable: true, digestible: true });
});
