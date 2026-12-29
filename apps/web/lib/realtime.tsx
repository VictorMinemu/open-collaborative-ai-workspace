"use client";

import {
  EventTypes,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  type RevokedFrame,
  topic,
  type WorkspaceBridge,
  type WorkspaceViewer,
} from "@ocw/contracts";
import {
  aggregatePresence,
  type ConnectionState,
  type ConnectionStatus,
  createActivityMonitor,
  type PresenceSnapshot,
  type PresentUser,
  RealtimeClient,
  type TopicFrame,
  type TopicListener,
  type WebSocketCtor,
  type WebSocketLike,
} from "@ocw/realtime-client";
import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { isApiError } from "./api";
import { onApprovalFrame, onApprovalsResync } from "./approval-cache";
import { clearAccessToken, getAccessToken } from "./auth-token";
import { helperDecisionFilter, invalidateHelperDecision } from "./background-keys";
import { currentBackgroundViewer } from "./background-viewer";
import { onWorkCardFrame, resetWorkCards, watchWorkCardViewer } from "./card-queries";
import { useRuntimeConfig } from "./config";
import { signedInMe, useMe } from "./queries";
import { oncePerClient, refreshAfterReplay } from "./replay-refresh";
import { purgeSharedViews } from "./shared-visibility";
import { applySidebarUpdated } from "./sidebar-state";

const RealtimeContext = createContext<RealtimeClient | null>(null);

/** Give the shared realtime client its ordinary socket lifecycle. Authentication
 * lives in the main process, so no proof or URL is accepted from this adapter. */
export function workspaceSocket(
  bridge: WorkspaceBridge,
  viewer: WorkspaceViewer,
  expired: () => void,
): WebSocketCtor {
  return class InstalledSocket implements WebSocketLike {
    readonly id = crypto.randomUUID();
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    private readonly release: () => void;
    constructor(url: string, protocols?: string | string[]) {
      if (url !== `${INSTALLED_WORKSPACE_ORIGIN}/ws` || protocols !== undefined)
        throw new Error("Invalid workspace endpoint");
      this.release = bridge.subscribe((event) => {
        if (event.id !== this.id || this.readyState === 3) return;
        if (event.op === "close") this.finish(event.code);
        else if (event.op === "open" && this.readyState === 0) {
          this.readyState = 1;
          this.onopen?.({});
        } else if (event.op === "message" && this.readyState === 1) this.onmessage?.({ data: event.data });
      });
      void bridge.socket({ id: this.id, op: "open", viewer }).then(
        (ok) => {
          if (!ok) this.finish(4401);
        },
        () => this.finish(1006),
      );
    }
    private finish(code: 1006 | 4401) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.release();
      this.onclose?.({ code });
      if (code === 4401) expired();
    }
    send(data: string) {
      if (this.readyState !== 1) return;
      void bridge.socket({ op: "send", id: this.id, data }).then(
        (ok) => {
          if (!ok) this.finish(4401);
        },
        () => this.finish(1006),
      );
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.release();
      void bridge.socket({ op: "close", id: this.id }).catch(() => {});
    }
  };
}

/** Input events that count as activity (RT-04 away); forwarded at most once per second. */
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"] as const;
const ACTIVITY_FORWARD_MS = 1000;

/**
 * Reports this tab's Away/Active state to the client (RT-04, 03-02 D-04): hidden tab → away at once; 5 minutes
 * without input in a visible tab → away; input or showing the tab again → online. Returns the cleanup.
 */
function reportActivity(client: RealtimeClient): () => void {
  const monitor = createActivityMonitor({ onChange: (s) => client.setPresence(s) });
  const onVisibility = () => monitor.visibility(document.visibilityState === "hidden");
  let lastForward = 0;
  const onActivity = () => {
    const now = Date.now();
    if (now - lastForward < ACTIVITY_FORWARD_MS) return;
    lastForward = now;
    monitor.activity();
  };
  onVisibility();
  document.addEventListener("visibilitychange", onVisibility);
  for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onActivity, { passive: true });
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onActivity);
    monitor.dispose();
  };
}

/**
 * Tells the client about the browser's network (`offline` / `online`): offline drops the socket at once (a dead network
 * can keep it "open" for minutes), online reconnects at once and replays from the cursors (07.1-09, D-03). Returns the
 * cleanup.
 */
function followNetwork(client: RealtimeClient): () => void {
  const onOnline = () => client.setNetwork(true);
  const onOffline = () => client.setNetwork(false);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  if (!navigator.onLine) client.setNetwork(false);
  return () => {
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
  };
}

/** A deploy takes under a minute: nobody should wait half of one more after the API is back. */
const BACKOFF_MAX_MS = 10_000;

/**
 * Coming back to the page (the tab shown, the window focused, the page restored after a sleep) checks the connection
 * at once. Timers are throttled or frozen while it is hidden, so this is the first moment a dead one can be noticed.
 */
function followWaking(client: RealtimeClient): () => void {
  const onVisible = () => {
    if (document.visibilityState === "visible") client.wake();
  };
  const onWake = () => client.wake();
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onWake);
  window.addEventListener("pageshow", onWake);
  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onWake);
    window.removeEventListener("pageshow", onWake);
  };
}

/**
 * One RealtimeClient (one WebSocket) per signed-in browser tab. Created when `/me` resolves, closed on
 * sign-out or when the session (sessionId) changes. The socket authenticates with a short-lived access JWT
 * fetched before every (re)connect (AUTH-06); the cached token is dropped with the client.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { wsUrl, workspace } = useRuntimeConfig();
  // Observe only: the (app) guard is the one that fetches /me.
  const me = useMe({ enabled: false });
  const viewer = workspace ? signedInMe(me) : me.data;
  const sessionId = viewer?.sessionId;
  const userId = workspace ? viewer?.user.id : undefined;
  const organizationId = workspace ? viewer?.organization.id : undefined;
  const refetch = me.refetch;
  const [client, setClient] = useState<RealtimeClient | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    if (workspace && (!userId || !organizationId)) return;
    const c = workspace
      ? new RealtimeClient({
          url: wsUrl,
          backoffMaxMs: BACKOFF_MAX_MS,
          // Main answers 4401 for more than an ended session, and a client that stops here only comes back when the
          // app is restarted. `/me` is the one that knows.
          verifySession: async () => {
            const { data, error } = await refetch();
            if (isApiError(error, 401)) return false;
            return !!error || data?.sessionId === sessionId;
          },
          WebSocket: workspaceSocket(
            workspace,
            { sessionId, userId: userId!, organizationId: organizationId! },
            // `verifySession` above reads `/me` again, and its 401 is what opens sign-in.
            () => {},
          ),
        })
      : new RealtimeClient({
          url: wsUrl,
          backoffMaxMs: BACKOFF_MAX_MS,
          getToken: (o) => getAccessToken(o),
        });
    const stopReporting = reportActivity(c);
    c.connect();
    const stopFollowing = followNetwork(c);
    const stopWaking = followWaking(c);
    setClient(c);
    return () => {
      stopWaking();
      stopFollowing();
      stopReporting();
      c.close();
      clearAccessToken();
      setClient(null);
    };
  }, [sessionId, wsUrl, workspace, userId, organizationId, refetch]);

  return (
    <RealtimeContext.Provider value={client}>
      <BootstrapLive />
      {children}
    </RealtimeContext.Provider>
  );
}

// ---------------------------------------------------------------- 07.26: the person's `user:` topic

/**
 * The § 3.8 query keys this file refreshes, written as literals so realtime.tsx imports no feature module (the query
 * files of plans 18, 19 and 21 import this one). realtime-bootstrap.test.tsx holds them to those modules' own keys.
 */
const BOOTSTRAP_KEYS = {
  onboarding: (agentId: string) => ["onboarding", agentId],
  import: (importId: string) => ["import", importId],
  imports: (agentId: string) => ["imports", agentId],
  proposal: (proposalId: string) => ["connector-proposal", proposalId],
  proposals: ["connector-proposals"],
  myProposals: ["my-connector-proposals"],
  sidebar: ["sidebar"],
} as const;

/** The notices that change the admin's Proposals tab (a new proposal) or the proposer's own list (a decision). */
const PROPOSED_NOTICE = "connector.proposed";
const DECIDED_NOTICES: ReadonlySet<string> = new Set([
  "connector.approved",
  "connector.rejected",
  "connector.expired",
]);

/** The id `field` of a frame's data, when it is one; null for anything else (the frame is then ignored). */
function idField(data: unknown, field: string): string | null {
  if (typeof data !== "object" || data === null) return null;
  const value = (data as Record<string, unknown>)[field];
  return Id.safeParse(value).success ? (value as string) : null;
}

// Drop stale names, counts and in-flight reads synchronously. A first detail
// cannot subscribe to its kind's updates until the response identifies it.
// Once loaded, the review owns its own live authorization and focus recovery.
const pendingReviewReads = new WeakMap<QueryClient, Set<Query>>();
export function resetReviewSummaries(qc: QueryClient) {
  const matches = qc.getQueryCache().findAll({
    predicate: ({ queryKey: [area, part], state }) =>
      area === "approvals-inbox" ||
      (area === "approvals" &&
        (part === "list" || part === "count" || (part === "detail" && state.status === "pending"))),
  });
  for (const query of matches) {
    if (query.state.status === "pending" && query.state.fetchStatus === "idle") continue;
    query.reset();
    if (!query.isActive()) continue;
    // Replayed frames and multiple permissions readers can overlap. Start a
    // single bounded refresh window, without postponing it for later frames.
    let pending = pendingReviewReads.get(qc);
    if (!pending) {
      pending = new Set();
      pendingReviewReads.set(qc, pending);
      setTimeout(() => {
        const reads = pendingReviewReads.get(qc);
        pendingReviewReads.delete(qc);
        if (!reads) return;
        void qc.refetchQueries({
          type: "active",
          predicate: (q) => reads.has(q) && q.state.status === "pending" && q.state.fetchStatus === "idle",
        });
      }, 100);
    }
    pending.add(query);
  }
}

const firstReviewDelivery = oncePerClient();
export function onReviewAccessFrame(qc: QueryClient, frame: TopicFrame) {
  if (
    frame.op === "ev" &&
    (frame.type === EventTypes.permissionRulesUpdated ||
      frame.type === EventTypes.memberUpdated ||
      frame.type === EventTypes.unitsUpdated ||
      frame.type === EventTypes.agentUpdated ||
      frame.type === EventTypes.agentDeleted) &&
    firstReviewDelivery(qc, frame)
  )
    resetReviewSummaries(qc);
}

/**
 * 07.26 (D-01, D-60; UI-SPEC § 9 Realtime): a durable frame on the person's `user:` topic refreshes only what it names.
 * `onboarding.updated` → the agent's onboarding row (the interview strip appears, leaves or moves);
 * `assistant_import.updated` → the import and the agent's imports; `connector_proposal.updated` → that proposal, the
 * admin lists and the person's own; a `connector.proposed` notice → the admin lists; an approved, rejected or expired one
 * → the person's own. Frames carry ids only and nothing else is read; every read after is the owner-only API.
 */
export function onBootstrapFrame(qc: QueryClient, frame: TopicFrame): void {
  onWorkCardFrame(qc, frame);
  if (frame.op !== "ev") return;
  onReviewAccessFrame(qc, frame);
  const invalidate = (queryKey: readonly string[]) => void qc.invalidateQueries({ queryKey });
  switch (frame.type) {
    case EventTypes.fileShareChanged:
      purgeSharedViews(qc);
      return;
    // Open chat cards stay live even when the phone drawer has unmounted.
    case EventTypes.approvalRequestUpdated:
    case EventTypes.questionUpdated: {
      const id = onApprovalFrame(qc, frame);
      const viewer = id && currentBackgroundViewer(qc);
      if (id && viewer) refreshAfterReplay(qc, helperDecisionFilter(viewer, id));
      return;
    }
    // ADR-0159: the person's sections or groups changed on one of their devices.
    case EventTypes.sidebarUpdated:
      applySidebarUpdated(qc);
      return;
    case EventTypes.onboardingUpdated: {
      const agentId = idField(frame.data, "agentId");
      if (agentId) invalidate(BOOTSTRAP_KEYS.onboarding(agentId));
      return;
    }
    case EventTypes.assistantImportUpdated: {
      const importId = idField(frame.data, "importId");
      const agentId = idField(frame.data, "agentId");
      if (!importId || !agentId) return;
      invalidate(BOOTSTRAP_KEYS.import(importId));
      invalidate(BOOTSTRAP_KEYS.imports(agentId));
      return;
    }
    case EventTypes.connectorProposalUpdated: {
      const proposalId = idField(frame.data, "proposalId");
      if (!proposalId) return;
      invalidate(BOOTSTRAP_KEYS.proposal(proposalId));
      invalidate(BOOTSTRAP_KEYS.proposals);
      invalidate(BOOTSTRAP_KEYS.myProposals);
      return;
    }
    case EventTypes.noticeCreated: {
      const kind = (frame.data as { kind?: unknown } | null)?.kind;
      if (kind === PROPOSED_NOTICE) invalidate(BOOTSTRAP_KEYS.proposals);
      else if (typeof kind === "string" && DECIDED_NOTICES.has(kind)) invalidate(BOOTSTRAP_KEYS.myProposals);
      return;
    }
    default:
      onSkillsFrame(qc, frame);
      return;
  }
}

/** Missed events (a resync): every onboarding row, import and proposal view is read again. */
export function onBootstrapResync(qc: QueryClient): void {
  resetWorkCards(qc);
  purgeSharedViews(qc);
  resetReviewSummaries(qc);
  onApprovalsResync(qc);
  void invalidateHelperDecision(qc, currentBackgroundViewer(qc));
  for (const queryKey of [
    ["onboarding"],
    ["import"],
    ["imports"],
    ["connector-proposal"],
    BOOTSTRAP_KEYS.proposals,
    BOOTSTRAP_KEYS.myProposals,
    BOOTSTRAP_KEYS.sidebar,
  ]) {
    void qc.invalidateQueries({ queryKey });
  }
}

// ---------------------------------------------------------------- 07.27: skills on the person's `user:` topic

/**
 * The Skills keys this file refreshes, as literals for the same reason as `BOOTSTRAP_KEYS` (skills-queries imports
 * nothing from here, but realtime.tsx stays free of feature modules). skills-queries.test.ts holds them equal to
 * `skillQueryKeys`.
 */
export const SKILL_KEYS = {
  all: ["skills"],
  lists: ["skills", "list"],
  skill: (skillId: string) => ["skills", "skill", skillId],
  review: (reviewId: string) => ["skills", "review", reviewId],
  import: (importId: string) => ["skills", "import", importId],
  importsToday: ["skills", "imports-today"],
} as const;

/**
 * 07.27 (D-60; UI-SPEC R20): `skill.updated` and `skill_offer.updated` refresh the lists and that skill's page;
 * `skill_review.updated` that review and its skill; `skill_import.updated` that import and today's count. Ids only; a
 * frame with anything else is ignored, and every read after is the person's own API call.
 */
export function onSkillsFrame(qc: QueryClient, frame: TopicFrame): void {
  if (frame.op !== "ev") return;
  const invalidate = (queryKey: readonly string[]) => void qc.invalidateQueries({ queryKey });
  switch (frame.type) {
    case EventTypes.skillUpdated:
    case EventTypes.skillOfferUpdated: {
      const skillId = idField(frame.data, "skillId");
      if (!skillId) return;
      invalidate(SKILL_KEYS.lists);
      invalidate(SKILL_KEYS.skill(skillId));
      return;
    }
    case EventTypes.skillReviewUpdated: {
      const reviewId = idField(frame.data, "reviewId");
      const skillId = idField(frame.data, "skillId");
      if (!reviewId || !skillId) return;
      invalidate(SKILL_KEYS.review(reviewId));
      invalidate(SKILL_KEYS.skill(skillId));
      return;
    }
    case EventTypes.skillImportUpdated: {
      const importId = idField(frame.data, "importId");
      if (!importId) return;
      invalidate(SKILL_KEYS.import(importId));
      invalidate(SKILL_KEYS.importsToday);
      return;
    }
    default:
      return;
  }
}

/** Missed events: every Skills view is read again. */
export function onSkillsResync(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: SKILL_KEYS.all });
}

/** Keeps the approval, onboarding, import, proposal and skills caches live from the person's `user:` topic; never moves focus. */
function BootstrapLive() {
  const qc = useQueryClient();
  const me = useMe({ enabled: false }).data;
  const userId = me?.user.id ?? null;
  const status = useRealtimeStatus();
  const scope = JSON.stringify([me?.sessionId, me?.organization.id, userId, status]);
  const previous = useRef(scope);
  const client = useRealtime();
  useEffect(() => {
    watchWorkCardViewer(qc);
    if (!client) return;
    let interrupted = false;
    return client.status.subscribe(({ status }) => {
      if (status === "closed" || status === "reconnecting") {
        if (!interrupted) resetWorkCards(qc, {}, "offline");
        interrupted = true;
      } else if (status === "open" && interrupted) {
        interrupted = false;
        resetWorkCards(qc, {}, "reconnect");
      }
    });
  }, [client, qc]);
  useEffect(() => {
    if (previous.current !== scope) {
      previous.current = scope;
      purgeSharedViews(qc);
    }
  }, [scope, qc]);
  useTopic(
    userId ? topic("user", userId) : null,
    (frame) => onBootstrapFrame(qc, frame),
    undefined,
    () => {
      onBootstrapResync(qc);
      onSkillsResync(qc);
    },
    {
      onRevoked: () => {
        purgeSharedViews(qc);
        resetReviewSummaries(qc);
      },
    },
  );
  return null;
}

/** The live client, or null while signed out / before `/me` resolves. */
export function useRealtime(): RealtimeClient | null {
  return useContext(RealtimeContext);
}

/** A subscription can be refused after its REST snapshot has loaded.
 * A replacement subscription or a recovered stream owns its own decision. */
export function interruptionGuard(check: (signal: AbortSignal) => Promise<void>) {
  let pending: AbortController | undefined;
  function cancel() {
    pending?.abort();
    pending = undefined;
  }
  return {
    cancel,
    check() {
      cancel();
      pending = new AbortController();
      return check(pending.signal);
    },
  };
}

/**
 * Subscribe to a topic for the lifetime of the component. The listener can change between renders without
 * re-subscribing. Pass `topic = null` to skip (e.g. while ids are loading). `opts.presence` marks the view that
 * shows the conversation: the user counts as "here" and `usePresence(topic)` gets data (RT-04). `opts.onRevoked`
 * runs when the server drops the topic because access was lost (RT-01); like the listener, it may change between
 * renders without re-subscribing.
 */
export function useTopic(
  topic: string | null,
  listener: TopicListener,
  afterSeq?: number,
  onResync?: (topic: string, resume: (lastSeq: number) => void) => void,
  opts?: {
    presence?: boolean;
    onRevoked?: (frame: RevokedFrame) => void;
    onInterrupted?: (signal: AbortSignal) => Promise<void>;
  },
): void {
  const client = useRealtime();
  const qc = useQueryClient();
  const listenerRef = useRef(listener);
  const resyncRef = useRef(onResync);
  const revokedRef = useRef(opts?.onRevoked);
  listenerRef.current = listener;
  resyncRef.current = onResync;
  revokedRef.current = opts?.onRevoked;

  const presence = opts?.presence === true;
  const onInterrupted = opts?.onInterrupted;
  useEffect(() => {
    if (!client || !topic) return;
    const guard = onInterrupted && interruptionGuard(onInterrupted);
    const clearCards = (revoked: boolean) => {
      const id = Id.safeParse(topic.slice(topic.indexOf(":") + 1)).data;
      if (!id) return;
      if (topic.startsWith("conv:"))
        resetWorkCards(qc, { conversationId: id }, revoked ? "discard" : "refresh");
      if (topic.startsWith("ws:")) resetWorkCards(qc, { sessionId: id }, revoked ? "discard" : "refresh");
    };
    const unsubscribe = client.subscribe(
      topic,
      (frame) => {
        if (!onWorkCardFrame(qc, frame)) listenerRef.current(frame);
      },
      {
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        onResync: (resume) => {
          clearCards(false);
          resyncRef.current?.(topic, resume);
        },
        onRevoked: (frame) => {
          clearCards(true);
          guard?.cancel();
          revokedRef.current?.(frame);
        },
        ...(guard ? { onInterrupted: guard.check, onSubscribed: guard.cancel } : {}),
        ...(presence ? { presence } : {}),
      },
    );
    return () => {
      guard?.cancel();
      unsubscribe();
    };
  }, [client, topic, afterSeq, presence, onInterrupted, qc]);
}

/** Stand-in store used while there is no client, so the hook order stays stable. */
const idleStore = createStore<ConnectionState>(() => ({ status: "idle", attempt: 0, lastError: null }));

export function useRealtimeStatus(): ConnectionStatus {
  const client = useRealtime();
  return useStore(client?.status ?? idleStore, (s) => s.status);
}

const idlePresence = createStore<PresenceSnapshot>(() => ({ topics: {} }));

/**
 * Who is here now in a `conv:`/`ws:` topic (RT-04), one entry per user (online beats away, online first). The
 * topic must also be subscribed with `useTopic(…, { presence: true })` for the server to send its presence. The selector returns the
 * store's own per-topic object (never a new array: zustand v5 would re-render forever); aggregation is memoised.
 */
export function usePresence(topic: string | null): PresentUser[] {
  const client = useRealtime();
  const conns = useStore(client?.presence ?? idlePresence, (s) => (topic ? s.topics[topic] : undefined));
  return useMemo(() => aggregatePresence(conns), [conns]);
}

/** A mounted app opens only after the server accepts its exact opaque cursor. A topic
 * error, gap or socket interruption must clear the projection before any replay. */
export const miniAppConnection =
  (client: RealtimeClient): import("./mini-app-mount").ConnectMount =>
  (name, afterSeq, events) => {
    if (!name.startsWith("map:") || client.status.getState().status !== "open") {
      events.lost("offline");
      return () => {};
    }
    const lost = () => events.lost("unavailable");
    const stop = client.status.subscribe((state) => {
      if (state.status !== "open") events.lost("offline");
    });
    const unsubscribe = client.subscribe(name, events.frame, {
      afterSeq,
      onSubscribed: events.ready,
      onInterrupted: lost,
      onResync: lost,
      onRevoked: lost,
    });
    return () => {
      stop();
      unsubscribe();
    };
  };
