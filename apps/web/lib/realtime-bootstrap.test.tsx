import {
  EventTypes,
  type WorkspaceBridge,
  type WorkspaceSocketCommand,
  type WorkspaceSocketEvent,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { approvalKeys } from "./approval-queries";
import { backgroundKey } from "./background-keys";
import { importKeys } from "./import-queries";
import { inboxKeys } from "./inbox-queries";
import { onboardingKeys } from "./onboarding-queries";
import { proposalKeys } from "./proposal-queries";
import { queryKeys } from "./queries";
import { onBootstrapFrame, onBootstrapResync, workspaceSocket } from "./realtime";
import { sidebarKeys } from "./sidebar-state";

type ApiModule = typeof import("@/lib/api");
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * 07.26-31 (D-01, D-60; UI-SPEC § 9 Realtime): a frame on the person's `user:` topic refreshes only what it names. The
 * frames carry ids only; `onBootstrapFrame` reads nothing else and only invalidates (every read is the owner-only API).
 * realtime.tsx writes the § 3.8 keys as literals; this test holds them to the feature modules' own keys.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const IMPORT = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000b1";
const PROPOSAL = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000c1";
const NOTICE = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000d1";
const OTHER = "5d0c9b1e-2a3f-4b6c-8d7e-0000000000e1";

let seq = 0;
const ev = (type: string, data: unknown): TopicFrame =>
  ({ op: "ev", topic: `user:${OTHER}`, seq: ++seq, type, data }) as TopicFrame;

/** A real client seeded with every key a frame could touch, with `invalidateQueries` spied. */
function seeded() {
  const qc = new QueryClient();
  for (const key of [
    onboardingKeys.state(AGENT),
    onboardingKeys.state(OTHER),
    importKeys.one(IMPORT),
    importKeys.one(OTHER),
    importKeys.list(AGENT),
    importKeys.list(OTHER),
    proposalKeys.list("all"),
    proposalKeys.list("pending"),
    proposalKeys.one(PROPOSAL),
    proposalKeys.one(OTHER),
    proposalKeys.mine,
    ["unrelated"],
  ]) {
    qc.setQueryData(key, { seeded: true });
  }
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const keys = () => invalidate.mock.calls.map((c) => c[0]?.queryKey);
  /** The seeded queries a call invalidated. */
  const stale = () =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.isInvalidated)
      .map((q) => q.queryKey);
  return { qc, invalidate, keys, stale };
}

describe("installed workspace socket", () => {
  const viewer = { userId: AGENT, organizationId: NOTICE, sessionId: IMPORT };
  function fakeBridge() {
    const listeners = new Set<(event: WorkspaceSocketEvent) => void>();
    const socket = vi.fn(async (_command: WorkspaceSocketCommand) => true);
    const request = vi.fn();
    const bridge: WorkspaceBridge = {
      socket,
      request,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    function emit(event: WorkspaceSocketEvent) {
      for (const listener of listeners) listener(event);
    }
    return { bridge, socket, request, emit, listeners };
  }
  it("opens with only the active viewer, reconnects without a renderer token and drops messages for a retired member", async () => {
    const { bridge, socket, request, emit, listeners } = fakeBridge();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const expired = vi.fn();
    try {
      const Ctor = workspaceSocket(bridge, viewer, expired);
      const url = "ocw-app://workspace/ws";
      expect(() => new Ctor("wss://other.invalid/ws")).toThrow();
      expect(() => new Ctor(url, ["foreign"])).toThrow();
      const first = new Ctor(url);
      const firstOpen = vi.fn();
      const messages = vi.fn();
      first.onopen = firstOpen;
      first.onmessage = messages;
      const id = socket.mock.calls[0]![0].id;
      expect(socket.mock.calls[0]![0]).toEqual({ op: "open", id, viewer });
      emit({ id, op: "open" });
      expect(firstOpen).toHaveBeenCalledOnce();
      first.send(JSON.stringify({ op: "ping" }));
      expect(socket).toHaveBeenCalledWith({ op: "send", id, data: '{"op":"ping"}' });
      first.close();
      expect(socket).toHaveBeenCalledWith({ op: "close", id });
      expect(listeners.size).toBe(0);
      const second = new (workspaceSocket(bridge, { ...viewer, userId: OTHER }, expired))(url);
      second.onmessage = messages;
      const next = socket.mock.calls.at(-1)![0].id;
      expect(next).not.toBe(id);
      emit({ id: next, op: "open" });
      emit({ id, op: "message", data: '{"op":"pong"}' });
      emit({ id, op: "close", code: 4401 });
      expect(messages).not.toHaveBeenCalled();
      expect(expired).not.toHaveBeenCalled();
      emit({ id: next, op: "message", data: '{"op":"pong"}' });
      expect(messages).toHaveBeenCalledOnce();
      emit({ id: next, op: "close", code: 4401 });
      expect(expired).toHaveBeenCalledOnce();
      expect(listeners.size).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("ignores the result of an outstanding open after the component releases the client", async () => {
    const { bridge, socket, listeners } = fakeBridge();
    const pending = Promise.withResolvers<boolean>();
    socket.mockReturnValueOnce(pending.promise);
    const expired = vi.fn();
    const Ctor = workspaceSocket(bridge, viewer, expired);
    const client = new Ctor("ocw-app://workspace/ws");
    const onclose = vi.fn();
    client.onclose = onclose;
    client.close();
    pending.resolve(false);
    await pending.promise;
    expect(listeners.size).toBe(0);
    expect(expired).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();
  });
});

describe("onBootstrapFrame", () => {
  it("refreshes only the current viewer’s linked helper approvals with the inbox closed", () => {
    const { qc, stale } = seeded();
    const viewer = `${AGENT}/${OTHER}`;
    qc.setQueryData(queryKeys.me, { organization: { id: AGENT }, user: { id: OTHER } });
    const keys = [
      backgroundKey(viewer, AGENT, "tasks", "active"),
      backgroundKey(viewer, AGENT, "tasks", "unrelated"),
      backgroundKey(viewer, AGENT, "tasks", "no-review"),
      backgroundKey(`${AGENT}/${IMPORT}`, AGENT, "tasks", "active"),
    ] as const;
    for (const [n, key] of keys.entries())
      qc.setQueryData(key, { helpers: [{ approvalId: n === 2 ? null : n === 1 ? OTHER : PROPOSAL }] });
    onBootstrapFrame(qc, ev(EventTypes.approvalRequestUpdated, { id: PROPOSAL, status: "unknown" }));
    expect(stale()).toEqual([]);
    onBootstrapFrame(qc, ev(EventTypes.approvalRequestUpdated, { id: PROPOSAL, status: "pending" }));
    expect(stale()).toEqual([keys[0]]);
    onBootstrapResync(qc);
    expect(stale().filter((key) => key[0] === "background")).toEqual([keys[0], keys[1]]);
  });

  it("refreshes a pending vote on the requester’s open card while the phone drawer and inbox are closed", () => {
    const { qc, stale } = seeded();
    const affected = [
      approvalKeys.detail(PROPOSAL),
      approvalKeys.list("requester", "pending"),
      approvalKeys.countOf("tool.call"),
      inboxKeys.all,
      ["chat", "card", PROPOSAL],
    ];
    for (const key of affected) qc.setQueryData(key, { approval: { id: PROPOSAL } });
    qc.setQueryData(approvalKeys.detail(OTHER), {});
    qc.setQueryData(["chat", "card", OTHER], { approval: { id: OTHER } });
    onBootstrapFrame(qc, ev(EventTypes.approvalRequestUpdated, { id: PROPOSAL, status: "pending" }));
    expect(stale()).toEqual(affected);
  });

  it("keeps an answered question scoped to one inbox refresh", () => {
    const { qc, keys } = seeded();
    const answer = ev(EventTypes.questionUpdated, { questionId: PROPOSAL, state: "answered" });
    onBootstrapFrame(qc, answer);
    onBootstrapFrame(qc, answer);
    expect(keys()).toEqual([inboxKeys.all]);
  });

  it("ignores an invalid vote event and reloads approval cards after missed updates", () => {
    const { qc, stale } = seeded();
    const detail = approvalKeys.detail(PROPOSAL);
    const card = ["chat", "card", PROPOSAL];
    qc.setQueryData(detail, {});
    qc.setQueryData(card, { approval: { id: PROPOSAL } });
    qc.setQueryData(["chat", "card", OTHER], {});
    onBootstrapFrame(qc, ev(EventTypes.approvalRequestUpdated, { id: PROPOSAL, status: "unknown" }));
    expect(stale()).toEqual([]);
    onBootstrapResync(qc);
    expect(stale()).toContainEqual(detail);
    expect(stale()).toContainEqual(card);
    expect(stale()).not.toContainEqual(["chat", "card", OTHER]);
  });

  it("onboarding.updated invalidates ['onboarding', agentId]", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, { agentId: AGENT }));
    expect(keys()).toEqual([["onboarding", AGENT]]);
    expect(stale()).toEqual([onboardingKeys.state(AGENT)]);
  });

  it("assistant_import.updated invalidates ['import', id] and ['imports', agentId], and nothing else", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { importId: IMPORT, agentId: AGENT }));
    expect(keys()).toEqual([
      ["import", IMPORT],
      ["imports", AGENT],
    ]);
    expect(stale()).toEqual([importKeys.one(IMPORT), importKeys.list(AGENT)]);
  });

  it("connector_proposal.updated invalidates the proposal keys", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.connectorProposalUpdated, { proposalId: PROPOSAL }));
    expect(keys()).toEqual([
      ["connector-proposal", PROPOSAL],
      ["connector-proposals"],
      ["my-connector-proposals"],
    ]);
    expect(stale()).toEqual([
      proposalKeys.list("all"),
      proposalKeys.list("pending"),
      proposalKeys.one(PROPOSAL),
      proposalKeys.mine,
    ]);
  });

  it("a connector.proposed notice refreshes the admin lists; approved, rejected or expired the person's own", () => {
    const notice = (kind: string) => ev(EventTypes.noticeCreated, { noticeId: NOTICE, kind, silent: false });
    const proposed = seeded();
    onBootstrapFrame(proposed.qc, notice("connector.proposed"));
    expect(proposed.keys()).toEqual([["connector-proposals"]]);
    for (const kind of ["connector.approved", "connector.rejected", "connector.expired"]) {
      const decided = seeded();
      onBootstrapFrame(decided.qc, notice(kind));
      expect(decided.keys()).toEqual([["my-connector-proposals"]]);
    }
  });

  it("any other notice, another event, an ephemeral frame or a frame missing its id invalidates nothing", () => {
    const { qc, invalidate } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.noticeCreated, { noticeId: NOTICE, kind: "mention", silent: false }));
    onBootstrapFrame(qc, ev(EventTypes.noticeCreated, { noticeId: NOTICE, silent: false }));
    onBootstrapFrame(qc, ev(EventTypes.messageCreated, { agentId: AGENT }));
    onBootstrapFrame(qc, {
      op: "eph",
      topic: `user:${OTHER}`,
      type: EventTypes.onboardingUpdated,
      data: { agentId: AGENT },
    } as TopicFrame);
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, {}));
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, { agentId: "not-an-id" }));
    onBootstrapFrame(qc, ev(EventTypes.onboardingUpdated, null));
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { importId: IMPORT }));
    onBootstrapFrame(qc, ev(EventTypes.assistantImportUpdated, { agentId: AGENT }));
    onBootstrapFrame(qc, ev(EventTypes.connectorProposalUpdated, {}));
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("sidebar.updated (ADR-0159)", () => {
  it("reads the person's sections and groups again", () => {
    const { qc, keys } = seeded();
    onBootstrapFrame(qc, ev(EventTypes.sidebarUpdated, { part: "groups" }));
    expect(keys()).toEqual([sidebarKeys.all]);
  });
});

describe("onBootstrapResync", () => {
  it("a resync (missed events) refreshes every onboarding, import and proposal key", () => {
    const { qc, keys, stale } = seeded();
    onBootstrapResync(qc);
    expect(keys()).toEqual([
      approvalKeys.all,
      inboxKeys.all,
      ["chat", "card"],
      ["onboarding"],
      ["import"],
      ["imports"],
      ["connector-proposal"],
      ["connector-proposals"],
      ["my-connector-proposals"],
      sidebarKeys.all,
    ]);
    expect(stale()).not.toContainEqual(["unrelated"]);
    expect(stale()).toHaveLength(11);
  });
});
