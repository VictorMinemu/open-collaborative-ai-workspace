import { describe, expect, it } from "vitest";
import { AgentCard, AgentCardDecisionRequest, AgentCardRoute, isAgentCardRoute } from "./agent-cards";
import {
  ACTION_APPROVAL_KINDS,
  APPROVAL_NOTE_MAX,
  ApprovalDecisionRequest,
  ApprovalDetail,
  ApprovalErrorCode,
  ApprovalKindId,
  ApprovalList,
  ApprovalListQuery,
  ApprovalMode,
  ApprovalRequestStatus,
  ApprovalRequestUpdatedEvent,
  ApprovalView,
  KNOWN_APPROVAL_KINDS,
  sentAsShown,
  WhatsAppSendCardView,
} from "./approvals";
import { EventTypes } from "./realtime";
import { ApprovalStatus as WorkZoneApprovalStatus } from "./work-session";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const now = "2026-10-12T10:00:00.000Z";
const hash = "a".repeat(64);

const summary = {
  id,
  kind: "memory.write",
  mode: "server_apply",
  status: "pending",
  actionHash: hash,
  requestedBy: { agentId: id, userId: id, displayName: "Scout" },
  createdAt: now,
  expiresAt: now,
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  viewerCan: ["decide"],
};

const proposal = {
  proposalId: id,
  scope: { id, kind: "unit", label: "Backend" },
  path: "clients/acme.md",
  op: "replace",
  baseVersion: 2,
  currentVersion: 2,
  base: "# Acme\n",
  proposed: "# Acme\nIBAN ES91 2100 0418 4502 0005 1332\n",
  linesAdded: 1,
  linesRemoved: 0,
  findings: [
    { kind: "iban", severity: "warn", source: "builtin", count: 1, samples: ["ES91 •••• 1332"], lines: [2] },
  ],
  spans: [{ kind: "iban", start: 12, end: 41 }],
  readerCount: 7,
  tainted: false,
  reason: "Saving Acme's bank details for invoicing",
  requestedBy: { agent: { id, displayName: "Scout" }, forUser: { id, displayName: "Sam Lee" } },
};

describe("approval contract (MEM-06, D-05, D-08)", () => {
  it("has the fixed statuses and modes", () => {
    expect(ApprovalRequestStatus.options).toEqual([
      "pending",
      "approved",
      "denied",
      "applied",
      "failed",
      "expired",
    ]);
    expect(ApprovalMode.options).toEqual(["server_apply", "grant"]);
    // The Work Zone approval status keeps its name and values (never renamed, D-09).
    expect(WorkZoneApprovalStatus.options).toEqual(["pending", "approved", "denied", "expired"]);
    expect(ApprovalErrorCode.options).toEqual([
      "approval_not_found",
      "approval_expired",
      "not_approver",
      "approval_action_changed",
      "approval_already_decided",
      "action_hash_required",
    ]);
  });

  it("a decision always names the 64-hex action hash the approver saw", () => {
    expect(ApprovalDecisionRequest.parse({ outcome: "approved", actionHash: hash })).toEqual({
      outcome: "approved",
      actionHash: hash,
    });
    for (const bad of ["a".repeat(63), "A".repeat(64), `${"a".repeat(63)}g`, ""]) {
      expect(ApprovalDecisionRequest.safeParse({ outcome: "denied", actionHash: bad }).success, bad).toBe(
        false,
      );
    }
    expect(ApprovalDecisionRequest.safeParse({ outcome: "approved" }).success).toBe(false);
    expect(ApprovalDecisionRequest.safeParse({ outcome: "maybe", actionHash: hash }).success).toBe(false);
  });

  it("an optional note is trimmed plain text of 1-280 characters (UI-SPEC R4)", () => {
    expect(APPROVAL_NOTE_MAX).toBe(280);
    const ok = (note: string) =>
      ApprovalDecisionRequest.safeParse({ outcome: "denied", actionHash: hash, note }).success;
    expect(ok("x".repeat(280))).toBe(true);
    expect(ok("x".repeat(281))).toBe(false);
    expect(ok("   ")).toBe(false);
    expect(ok("Two lines\nare fine")).toBe(true);
    expect(ok("no\u0000control")).toBe(false);
    expect(
      ApprovalDecisionRequest.parse({ outcome: "denied", actionHash: hash, note: "  not this file  " }).note,
    ).toBe("not this file");
  });

  it("kind ids are an open set of dotted ids; memory.write is known", () => {
    for (const k of ["memory.write", "tool.call", "work_zone.start", "a.b.c"]) {
      expect(ApprovalKindId.safeParse(k).success, k).toBe(true);
    }
    for (const k of ["Memory.Write", "memory", "memory.", ".write", "memory..write", "memory.wr-ite"]) {
      expect(ApprovalKindId.safeParse(k).success, k).toBe(false);
    }
    expect(KNOWN_APPROVAL_KINDS).toContain("memory.write");
    for (const k of KNOWN_APPROVAL_KINDS) expect(ApprovalKindId.safeParse(k).success, k).toBe(true);
  });

  it("KNOWN_APPROVAL_KINDS appends Work Zone connector calls and session changes after delegated changes", () => {
    // Appended after the existing three (append-only, 07.26 D-06, D-28), then skill.save and skill.publish (appended,
    // 07.27 D-11, D-45).
    expect(KNOWN_APPROVAL_KINDS).toEqual([
      "memory.write",
      "tool.call",
      "work_zone.start",
      "memory.profile",
      "connector.add",
      "skill.save",
      "skill.publish",
      "work_project.create",
      "work_project.update",
      "mini_app.publish",
      "mini_app.migration",
      "mini_app.recovery",
      "mini_app.public",
      "agent.delegate_change",
      // Phase 07.42 (ADR-0117 §4).
      "work_connector.call",
      // ADR-0129.
      "work_zone.change",
      // Phase 34 (34-02, D-03): a send to the member's own WhatsApp.
      "whatsapp.send",
      // ADR-0161.
      "settings.change",
      // ADR-0173.
      "app.share",
      "app.company",
    ]);
    expect(ACTION_APPROVAL_KINDS.slice(-4)).toEqual([
      "whatsapp.send",
      "settings.change",
      "app.share",
      "app.company",
    ]);
    // An installed app asks with the list it was built with, which only ever grows at its end.
    const older = ACTION_APPROVAL_KINDS.slice(0, -2).join(",");
    expect(ApprovalListQuery.parse({ role: "decider", kinds: older }).kinds).toHaveLength(
      ACTION_APPROVAL_KINDS.length - 2,
    );
    const mixed = [...ACTION_APPROVAL_KINDS].reverse().join(",");
    expect(ApprovalListQuery.safeParse({ role: "decider", kinds: mixed }).success).toBe(false);
    // The approvals inbox's "all" filter is the whole action list, so it parses with the new kind in it.
    expect(
      ApprovalListQuery.parse({ role: "decider", kinds: ACTION_APPROVAL_KINDS.join(",") }).kinds,
    ).toEqual([...ACTION_APPROVAL_KINDS]);
    for (const kind of ["memory.profile", "connector.add", "skill.save", "skill.publish"]) {
      expect(ApprovalKindId.safeParse(kind).success, kind).toBe(true);
    }
  });

  it("a detail carries a memory-proposal view or the generic fields view; unknown views fail", () => {
    const memory = { ...summary, view: { type: "memory_proposal", proposal } };
    expect(ApprovalDetail.parse(memory)).toEqual(memory);
    const generic = {
      ...summary,
      kind: "tool.call",
      mode: "grant",
      view: { type: "fields", title: "Run deploy", fields: [{ label: "Tool", value: "deploy" }] },
    };
    expect(ApprovalDetail.parse(generic)).toEqual(generic);
    expect(ApprovalDetail.safeParse({ ...summary, view: { type: "html", body: "<b>x</b>" } }).success).toBe(
      false,
    );
    expect(
      ApprovalDetail.safeParse({
        ...summary,
        view: { type: "fields", title: "x", fields: Array(13).fill({ label: "a", value: "b" }) },
      }).success,
    ).toBe(false);
    // A memory proposal view must carry the highlighted spans (UI-SPEC R5).
    const { spans: _spans, ...noSpans } = proposal;
    expect(
      ApprovalDetail.safeParse({ ...summary, view: { type: "memory_proposal", proposal: noSpans } }).success,
    ).toBe(false);
  });

  it("decided summaries carry who decided, when, the note and the result", () => {
    const decided = {
      ...summary,
      status: "applied",
      decidedAt: now,
      decidedBy: { id, displayName: "Ana Pérez" },
      decisionNote: "Looks right",
      resultCode: null,
      viewerCan: [],
    };
    expect(ApprovalList.parse({ items: [decided], nextCursor: null }).items[0]).toEqual(decided);
    expect(
      ApprovalList.safeParse({ items: [{ ...decided, viewerCan: ["approve"] }], nextCursor: null }).success,
    ).toBe(false);
  });

  it("a summary may carry the kind's headline for inbox rows (07.2-13)", () => {
    const headline = {
      title: "Append to clients/acme.md",
      context: "Ventas · Team",
      requester: "Scout for Sam Lee",
      tags: [
        { label: "IBAN", tone: "warning" },
        { label: "Used web content", tone: "warning" },
      ],
    };
    expect(
      ApprovalList.parse({ items: [{ ...summary, headline }], nextCursor: null }).items[0]?.headline,
    ).toEqual(headline);
    expect(ApprovalList.parse({ items: [summary], nextCursor: null }).items[0]?.headline).toBeUndefined();
    const bad = { ...headline, tags: [{ label: "IBAN", tone: "red" }] };
    expect(ApprovalList.safeParse({ items: [{ ...summary, headline: bad }], nextCursor: null }).success).toBe(
      false,
    );
  });

  it("list queries require a role", () => {
    expect(ApprovalListQuery.safeParse({}).success).toBe(false);
    expect(ApprovalListQuery.parse({ role: "decider", status: "pending", kind: "memory.write" })).toEqual({
      role: "decider",
      status: "pending",
      kind: "memory.write",
    });
    expect(ApprovalListQuery.safeParse({ role: "admin" }).success).toBe(false);
  });

  it("list queries may filter by up to six kinds (07.5, UI-SPEC R1)", () => {
    expect(ApprovalListQuery.parse({ role: "decider", kinds: "tool.call,work_zone.start" }).kinds).toEqual([
      "tool.call",
      "work_zone.start",
    ]);
    expect(ApprovalListQuery.parse({ role: "decider", kinds: "memory.write" }).kinds).toEqual([
      "memory.write",
    ]);
    expect(ApprovalListQuery.parse({ role: "decider" })).not.toHaveProperty("kinds");
    expect(
      ApprovalListQuery.safeParse({ role: "decider", kinds: "a.a,b.b,c.c,d.d,e.e,f.f,g.g" }).success,
    ).toBe(false);
    expect(ApprovalListQuery.safeParse({ role: "decider", kinds: "tool.call,,memory.write" }).success).toBe(
      false,
    );
    expect(ApprovalListQuery.safeParse({ role: "decider", kinds: "" }).success).toBe(false);
    expect(ApprovalListQuery.safeParse({ role: "decider", kinds: "bad id" }).success).toBe(false);
  });

  it("a list carries the pending total and 07.5 headlines (agent, origin, chips, useBy)", () => {
    expect(ApprovalList.parse({ items: [], nextCursor: null, total: 3 }).total).toBe(3);
    expect(ApprovalList.parse({ items: [], nextCursor: null })).not.toHaveProperty("total");
    expect(ApprovalList.safeParse({ items: [], nextCursor: null, total: 101 }).success).toBe(false);
    const headline = {
      title: "Run create_invoice on Acme CRM",
      context: null,
      requester: "Scout for Ana Pérez",
      tags: [],
      agent: { id, displayName: "Scout" },
      origin: { kind: "channel", name: "ops" },
      chips: [
        { kind: "source", label: "Acme CRM", icon: "plug" },
        { kind: "device", label: "MacBook Pro", state: "online" },
        { kind: "tainted", label: "Outside content" },
      ],
      useBy: null,
    };
    expect(
      ApprovalList.parse({ items: [{ ...summary, headline }], nextCursor: null }).items[0]?.headline,
    ).toEqual(headline);
    expect(
      ApprovalList.parse({ items: [{ ...summary, headline: null }], nextCursor: null }).items[0]?.headline,
    ).toBe(null);
    const chip = headline.chips[0];
    expect(
      ApprovalList.safeParse({
        items: [{ ...summary, headline: { ...headline, chips: [chip, chip, chip, chip] } }],
        nextCursor: null,
      }).success,
    ).toBe(false);
    expect(
      ApprovalList.safeParse({
        items: [
          { ...summary, headline: { ...headline, chips: [{ kind: "source", label: "x".repeat(81) }] } },
        ],
        nextCursor: null,
      }).success,
    ).toBe(false);
  });

  it("approval_request.updated carries ids and status only", () => {
    expect(EventTypes.approvalRequestUpdated).toBe("approval_request.updated");
    // The Work Zone event keeps its name (never renamed).
    expect(EventTypes.approvalUpdated).toBe("approval.updated");
    expect(ApprovalRequestUpdatedEvent.parse({ id, status: "applied" })).toEqual({ id, status: "applied" });
    expect(ApprovalRequestUpdatedEvent.safeParse({ id, status: "done" }).success).toBe(false);
  });
});

describe("Agent Cards for platform-owned approvals (D-08, UI-SPEC R4/R6)", () => {
  const legacy = {
    kind: "approval",
    title: "Deploy to staging?",
    fields: [{ label: "Branch", value: "main" }],
    status: "pending",
    actions: [{ kind: "approve", label: "Approve" }],
    version: 1,
    decision: {
      outcome: "approved",
      by: { kind: "user", id, displayName: "Ana Pérez" },
      at: now,
    },
    updatedAt: now,
  };

  it("an old card payload still parses", () => {
    expect(AgentCard.parse(legacy)).toEqual(legacy);
  });

  it("a platform-owned card links its approval and shows the decision note", () => {
    const card = {
      ...legacy,
      platformOwned: true,
      approval: {
        id,
        actionHash: hash,
        status: "pending",
        requestedForUserId: id,
        warnings: ["Read web or tool content this turn"],
      },
      decision: { ...legacy.decision, note: "Only the invoicing part" },
    };
    expect(AgentCard.parse(card)).toEqual(card);
    expect(AgentCard.parse({ ...card, approval: null }).approval).toBeNull();
    expect(
      AgentCard.parse({ ...card, approval: { ...card.approval, requestedForUserId: null } }).approval,
    ).toEqual({
      ...card.approval,
      requestedForUserId: null,
    });
    expect(
      AgentCard.safeParse({ ...card, approval: { ...card.approval, warnings: ["a", "b", "c", "d"] } })
        .success,
    ).toBe(false);
    expect(
      AgentCard.safeParse({ ...card, approval: { ...card.approval, warnings: ["x".repeat(201)] } }).success,
    ).toBe(false);
    expect(AgentCard.safeParse({ ...card, approval: { ...card.approval, actionHash: "nope" } }).success).toBe(
      false,
    );
    expect(
      AgentCard.safeParse({ ...card, decision: { ...card.decision, note: "x".repeat(281) } }).success,
    ).toBe(false);
  });

  it("card decisions may carry the action hash and a note", () => {
    expect(AgentCardDecisionRequest.parse({ outcome: "approved" })).toEqual({ outcome: "approved" });
    expect(AgentCardDecisionRequest.parse({ outcome: "approved", actionHash: hash })).toEqual({
      outcome: "approved",
      actionHash: hash,
    });
    expect(AgentCardDecisionRequest.parse({ outcome: "denied", actionHash: hash, note: " no " })).toEqual({
      outcome: "denied",
      actionHash: hash,
      note: "no",
    });
    expect(AgentCardDecisionRequest.safeParse({ outcome: "denied", actionHash: "x" }).success).toBe(false);
    expect(AgentCardDecisionRequest.safeParse({ outcome: "denied", note: "" }).success).toBe(false);
  });

  it("/memory is an internal card route; external URLs stay refused", () => {
    expect(AgentCardRoute.safeParse(`/memory/proposals/${id}`).success).toBe(true);
    expect(isAgentCardRoute("/memory")).toBe(true);
    for (const bad of ["https://evil.example/memory", "//evil.example", "/memoryx", "/memory/../settings"]) {
      expect(isAgentCardRoute(bad), bad).toBe(false);
    }
  });
});

it("a fields view names the call and its session by stable ids only (07.42-17)", () => {
  const view = { type: "fields", title: "Claude Code wants to use CRM", fields: [] };
  const id = "00000000-0000-4000-8000-000000000001";
  const call = {
    sessionId: id,
    promptId: id,
    callId: id,
    runtime: "claude-code",
    author: { id, name: "Ana Prieto" },
  };
  expect(ApprovalView.parse({ ...view, call })).toEqual({ ...view, call });
  for (const key of Object.keys(call))
    expect(ApprovalView.safeParse({ ...view, call: { ...call, [key]: undefined } }).success).toBe(false);
  for (const wrong of [{ sessionId: "../x" }, { route: "/work-zone/x" }, { accountLabel: "soporte@" }])
    expect(ApprovalView.safeParse({ ...view, call: { ...call, ...wrong } }).success).toBe(false);
});

describe("what a fields view says will be sent", () => {
  const none = { hiddenCharacters: false, maskedSecret: false };
  const sent = { from: 2, cut: false, notices: none, json: "{}" };
  const view = { type: "fields", title: "x", fields: [{ label: "a", value: "b" }] } as const;

  it("is optional, and all of it is there or none", () => {
    expect(ApprovalView.parse(view)).toEqual(view);
    expect(ApprovalView.parse({ ...view, sent })).toEqual({ ...view, sent });
    for (const key of Object.keys(sent))
      expect(ApprovalView.safeParse({ ...view, sent: { ...sent, [key]: undefined } }).success).toBe(false);
    for (const from of [-1, 1.5, 13])
      expect(ApprovalView.safeParse({ ...view, sent: { ...sent, from } }).success).toBe(false);
  });

  it("counts as shown whole only when the server says that nothing was changed for the screen", () => {
    expect(sentAsShown(sent)).toBe(true);
    expect(sentAsShown(undefined)).toBe(false);
    expect(sentAsShown({ ...sent, cut: true })).toBe(false);
    expect(sentAsShown({ ...sent, notices: { ...none, hiddenCharacters: true } })).toBe(false);
    expect(sentAsShown({ ...sent, notices: { ...none, maskedSecret: true } })).toBe(false);
  });
});

describe("the whatsapp.send view (Phase 34, D-03, UI-SPEC § 6)", () => {
  const DRAFT = "10000000-0000-4000-8000-000000000031";
  const send = {
    draftId: DRAFT,
    chatName: "Equipo producto",
    group: true,
    body: "Vale, lo miro mañana.",
    digest: "a".repeat(64),
    tainted: true,
    edited: false,
    state: "pending" as const,
    reason: null,
    recipientWarnings: [],
  };

  it("rides on the fields view of the review and on the owner's card, with the draft it edits", () => {
    const view = ApprovalView.parse({ type: "fields", title: "WhatsApp", fields: [], whatsappSend: send });
    expect(view.type === "fields" && view.whatsappSend?.draftId).toBe(DRAFT);
    expect(WhatsAppSendCardView.parse(send).body).toBe(send.body);
    const card = AgentCard.parse({
      kind: "whatsapp",
      title: "Borrador de WhatsApp para revisar",
      fields: [],
      status: "pending",
      actions: [],
      version: 1,
      decision: null,
      updatedAt: "2026-12-28T09:00:00.000Z",
      platformOwned: true,
      whatsappSend: send,
    });
    expect(card.whatsappSend?.digest).toBe(send.digest);
  });

  it("is strict: no chat id, JID or number field rides along", () => {
    expect(WhatsAppSendCardView.safeParse({ ...send, jid: "34600000000@s.whatsapp.net" }).success).toBe(
      false,
    );
    expect(WhatsAppSendCardView.safeParse({ ...send, draftId: "x" }).success).toBe(false);
  });
});
