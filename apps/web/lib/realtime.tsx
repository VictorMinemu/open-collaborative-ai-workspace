"use client";

import { EventTypes, Id, type RevokedFrame, topic } from "@ocw/contracts";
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
} from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { clearAccessToken, getAccessToken } from "./auth-token";
import { useRuntimeConfig } from "./config";
import { useMe } from "./queries";

const RealtimeContext = createContext<RealtimeClient | null>(null);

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

/**
 * One RealtimeClient (one WebSocket) per signed-in browser tab. Created when `/me` resolves, closed on
 * sign-out or when the session (sessionId) changes. The socket authenticates with a short-lived access JWT
 * fetched before every (re)connect (AUTH-06); the cached token is dropped with the client.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { wsUrl } = useRuntimeConfig();
  // Observe only: the (app) guard is the one that fetches /me.
  const me = useMe({ enabled: false });
  const sessionId = me.data?.sessionId ?? null;
  const [client, setClient] = useState<RealtimeClient | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    const c = new RealtimeClient({ url: wsUrl, getToken: (o) => getAccessToken(o) });
    const stopReporting = reportActivity(c);
    c.connect();
    const stopFollowing = followNetwork(c);
    setClient(c);
    return () => {
      stopFollowing();
      stopReporting();
      c.close();
      clearAccessToken();
      setClient(null);
    };
  }, [sessionId, wsUrl]);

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

/**
 * 07.26 (D-01, D-60; UI-SPEC § 9 Realtime): a durable frame on the person's `user:` topic refreshes only what it names.
 * `onboarding.updated` → the agent's onboarding row (the interview strip appears, leaves or moves);
 * `assistant_import.updated` → the import and the agent's imports; `connector_proposal.updated` → that proposal, the
 * admin lists and the person's own; a `connector.proposed` notice → the admin lists; an approved, rejected or expired one
 * → the person's own. Frames carry ids only and nothing else is read; every read after is the owner-only API.
 */
export function onBootstrapFrame(qc: QueryClient, frame: TopicFrame): void {
  if (frame.op !== "ev") return;
  const invalidate = (queryKey: readonly string[]) => void qc.invalidateQueries({ queryKey });
  switch (frame.type) {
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
  for (const queryKey of [
    ["onboarding"],
    ["import"],
    ["imports"],
    ["connector-proposal"],
    BOOTSTRAP_KEYS.proposals,
    BOOTSTRAP_KEYS.myProposals,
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

/** Keeps the onboarding, import, proposal and skills caches live from the person's `user:` topic; never moves focus. */
function BootstrapLive() {
  const qc = useQueryClient();
  const userId = useMe({ enabled: false }).data?.user.id ?? null;
  useTopic(
    userId ? topic("user", userId) : null,
    (frame) => onBootstrapFrame(qc, frame),
    undefined,
    () => {
      onBootstrapResync(qc);
      onSkillsResync(qc);
    },
  );
  return null;
}

/** The live client, or null while signed out / before `/me` resolves. */
export function useRealtime(): RealtimeClient | null {
  return useContext(RealtimeContext);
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
  onResync?: () => void,
  opts?: { presence?: boolean; onRevoked?: (frame: RevokedFrame) => void },
): void {
  const client = useRealtime();
  const listenerRef = useRef(listener);
  const resyncRef = useRef(onResync);
  const revokedRef = useRef(opts?.onRevoked);
  listenerRef.current = listener;
  resyncRef.current = onResync;
  revokedRef.current = opts?.onRevoked;

  const presence = opts?.presence === true;
  useEffect(() => {
    if (!client || !topic) return;
    return client.subscribe(topic, (frame) => listenerRef.current(frame), {
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      onResync: () => resyncRef.current?.(),
      onRevoked: (frame) => revokedRef.current?.(frame),
      ...(presence ? { presence } : {}),
    });
  }, [client, topic, afterSeq, presence]);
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
