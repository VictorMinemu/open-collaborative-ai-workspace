"use client";

import {
  CreateSidebarGroupResponse,
  legacySidebarSections,
  type SidebarArea,
  type SidebarGroup,
  SidebarGroupList,
  SidebarSectionKey,
  type SidebarSections,
  SidebarState,
  sidebarOpenByDefault,
  type UpdateSidebarSectionsRequest,
  UpdateSidebarSectionsResponse,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { api, isApiError, isUnavailable } from "./api";
import { useMe } from "./queries";

/**
 * A person's sidebar (ADR-0159): which sections are open and their groups of chats. The server keeps both, so they are
 * the same on every device. The browser keeps, per person and organization, a copy of the open sections (to draw the
 * sidebar at once, also offline) and the changes the server does not have yet. It holds section keys and booleans only:
 * a group's name is never written to the browser's storage.
 */

export const sidebarKeys = {
  all: ["sidebar"] as const,
  state: (owner: string) => ["sidebar", owner] as const,
};

// ---------------------------------------------------------------- the browser's copy

const STORAGE_PREFIX = "ocw.sidebar.v1:";
/** What versions before ADR-0159 kept in this browser; read once per person, never written or removed. */
const OLD_WORK_ZONE = "ocw.workzone.sidebar.v1";
const OLD_CHAT = "ocw.chat.sections.collapsed";

export interface LocalSidebar {
  /** The server's sections as last seen; null before the first answer. */
  sections: SidebarSections | null;
  /** Changes the server does not have yet. */
  pending: SidebarSections;
  /** The old versions' state was sent (or there was none). */
  imported: boolean;
}

const FRESH: LocalSidebar = Object.freeze({ sections: null, pending: {}, imported: false });
/** Before hydration and without a session: nothing known and nothing to import. */
const NOBODY: LocalSidebar = Object.freeze({ sections: null, pending: {}, imported: true });
const NONE: SidebarSections = Object.freeze({});

function sectionsOf(value: unknown): SidebarSections | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([k, v]) => typeof v === "boolean" && SidebarSectionKey.safeParse(k).success,
    ),
  );
}

function parseLocal(raw: string | null): LocalSidebar {
  try {
    const value = raw ? JSON.parse(raw) : null;
    if (typeof value !== "object" || value === null) return FRESH;
    return {
      sections: sectionsOf(value.sections),
      pending: sectionsOf(value.pending) ?? {},
      imported: value.imported === true,
    };
  } catch {
    return FRESH;
  }
}

type SidebarStorage = Pick<Storage, "getItem" | "setItem">;
type Listen = (onChange: (key: string | null) => void) => () => void;

export function createSidebarLocal(storage: () => SidebarStorage | null, listen: Listen) {
  const cache = new Map<string, LocalSidebar>();
  const oldState = new Map<string, SidebarSections>();
  const subscribers = new Set<() => void>();
  let unlisten: (() => void) | null = null;
  const notify = () => {
    for (const fn of subscribers) fn();
  };
  const stored = (key: string): string | null => {
    try {
      return storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };

  function read(owner: string | null): LocalSidebar {
    if (!owner) return NOBODY;
    let state = cache.get(owner);
    if (!state) {
      state = parseLocal(stored(STORAGE_PREFIX + owner));
      cache.set(owner, state);
    }
    return state;
  }

  function update(owner: string, patch: Partial<LocalSidebar>): void {
    const next = { ...read(owner), ...patch };
    cache.set(owner, next);
    try {
      storage()?.setItem(STORAGE_PREFIX + owner, JSON.stringify(next));
    } catch {
      // Private mode or quota: the state still applies on this page.
    }
    notify();
  }

  return {
    read,
    update,
    choose(owner: string, key: string, open: boolean): void {
      update(owner, { pending: { ...read(owner).pending, [key]: open } });
    },
    /** The old versions' sections while they wait to be sent; empty afterwards. The same object between reads. */
    legacy(owner: string | null): SidebarSections {
      if (!owner || read(owner).imported) return NONE;
      let old = oldState.get(owner);
      if (!old) {
        old = legacySidebarSections({ workZone: stored(OLD_WORK_ZONE), chat: stored(OLD_CHAT) });
        oldState.set(owner, old);
      }
      return old;
    },
    subscribe(onChange: () => void): () => void {
      subscribers.add(onChange);
      // Another tab of the same person wrote.
      unlisten ??= listen((key) => {
        if (key !== null && !key.startsWith(STORAGE_PREFIX)) return;
        cache.clear();
        notify();
      });
      return () => {
        subscribers.delete(onChange);
        if (subscribers.size === 0) {
          unlisten?.();
          unlisten = null;
        }
      };
    },
  };
}
export type SidebarLocal = ReturnType<typeof createSidebarLocal>;

/** A choice as it applies now: this browser's unsent change, the server's (or its last copy), the old state, the default. */
export function sectionIsOpen(
  key: string,
  from: {
    pending: SidebarSections;
    server: SidebarSections | undefined;
    cached: SidebarSections | null;
    legacy: SidebarSections;
  },
): boolean {
  return (
    from.pending[key] ?? (from.server ?? from.cached)?.[key] ?? from.legacy[key] ?? sidebarOpenByDefault(key)
  );
}

// ---------------------------------------------------------------- sending changes

/** Refused for good: sending the same change again cannot help. Offline, 5xx, a lost session or an older API can. */
const isFinal = (err: unknown) =>
  isApiError(err) && err.status >= 400 && err.status < 500 && ![401, 404, 408, 429].includes(err.status);

/**
 * Sends what the server does not have: first the old versions' state (once, filling only what the server has no choice
 * for), then the unsent changes, one request at a time. What fails stays for the next call.
 */
export function createSidebarSync(
  local: SidebarLocal,
  send: (body: UpdateSidebarSectionsRequest) => Promise<{ sections: SidebarSections }>,
) {
  const running = new Set<string>();
  return async function sync(qc: QueryClient, owner: string): Promise<void> {
    if (running.has(owner)) return;
    running.add(owner);
    const accept = async (sections: SidebarSections) => {
      // A read that began before this write must not bring the old state back.
      const queryKey = sidebarKeys.state(owner);
      await qc.cancelQueries({ queryKey });
      // The first read of all, stopped before it brought the groups: it starts again.
      if (qc.getQueryData(queryKey) === undefined) void qc.refetchQueries({ queryKey });
      else qc.setQueryData<SidebarState>(queryKey, (prev) => prev && { ...prev, sections });
    };
    try {
      if (!local.read(owner).imported) {
        const old = local.legacy(owner);
        if (Object.keys(old).length > 0) {
          try {
            const { sections } = await send({ open: old, onlyMissing: true });
            await accept(sections);
            local.update(owner, { sections });
          } catch (err) {
            if (!isFinal(err)) return;
          }
        }
        local.update(owner, { imported: true });
      }
      for (;;) {
        const batch = local.read(owner).pending;
        if (Object.keys(batch).length === 0) return;
        let sections: SidebarSections | undefined;
        try {
          ({ sections } = await send({ open: batch }));
          await accept(sections);
        } catch (err) {
          if (!isFinal(err)) return;
        }
        // Only what was sent is done: a change made meanwhile goes in the next round.
        const pending = Object.fromEntries(
          Object.entries(local.read(owner).pending).filter(([k, v]) => batch[k] !== v),
        );
        local.update(owner, { pending, ...(sections ? { sections } : {}) });
      }
    } finally {
      running.delete(owner);
    }
  };
}

const local = createSidebarLocal(
  () => (typeof window === "undefined" ? null : window.localStorage),
  (onChange) => {
    const handler = (e: StorageEvent) => onChange(e.key);
    window.addEventListener("storage", handler);
    return () => window.removeEventListener("storage", handler);
  },
);
const sync = createSidebarSync(local, (body) =>
  api.patch("/api/v1/me/sidebar/sections", { body, schema: UpdateSidebarSectionsResponse }),
);

// ---------------------------------------------------------------- hooks

function useOwner(): string | null {
  const me = useMe({ enabled: false }).data;
  return me ? `${me.organization.id}:${me.user.id}` : null;
}

/** The API said no; a proxy's own 404 while the API restarts is not its answer. */
const refused = (err: unknown) =>
  isApiError(err) && err.status >= 400 && err.status < 500 && !isUnavailable(err);

function useSidebarState(owner: string | null) {
  return useQuery({
    enabled: owner !== null,
    queryKey: sidebarKeys.state(owner ?? ""),
    queryFn: ({ signal }) => api.get("/api/v1/me/sidebar", { schema: SidebarState, signal }),
    retry: (n, err) => !refused(err) && n < 2,
    // Every row reads this: one that mounts after a failure must not ask again, or the list would never settle.
    retryOnMount: false,
    refetchInterval: (q) =>
      q.state.data === undefined && q.state.error && !refused(q.state.error) ? 30_000 : false,
    staleTime: 30_000,
    // Back online: read again, which also sends what waited.
    refetchOnReconnect: "always",
  });
}

export interface SidebarSectionState {
  /** False until the person's choices are known: draw a placeholder, never sections that would then jump. */
  ready: boolean;
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
}

/** The person's open sections (`SidebarSectionKey`), on every device; a toggle applies at once, also offline. */
export function useSidebarSections(): SidebarSectionState {
  const qc = useQueryClient();
  const owner = useOwner();
  const query = useSidebarState(owner);
  const mine = useSyncExternalStore(
    local.subscribe,
    () => local.read(owner),
    () => NOBODY,
  );
  const server = query.data?.sections;

  useEffect(() => {
    if (owner && server) local.update(owner, { sections: server });
  }, [owner, server]);
  // Every answer is a sign of a connection: send what waits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `dataUpdatedAt` is the trigger, not an input
  useEffect(() => {
    if (owner) void sync(qc, owner);
  }, [qc, owner, query.dataUpdatedAt]);

  const isOpen = useCallback(
    (key: string) =>
      sectionIsOpen(key, {
        pending: mine.pending,
        server,
        cached: mine.sections,
        legacy: mine.imported ? NONE : local.legacy(owner),
      }),
    [mine, server, owner],
  );
  const toggle = useCallback(
    (key: string) => {
      if (!owner) return;
      const now = local.read(owner);
      const open = sectionIsOpen(key, {
        pending: now.pending,
        server: qc.getQueryData<SidebarState>(sidebarKeys.state(owner))?.sections,
        cached: now.sections,
        legacy: local.legacy(owner),
      });
      local.choose(owner, key, !open);
      void sync(qc, owner);
    },
    [qc, owner],
  );
  const ready = owner === null || mine.sections !== null || query.isFetched || query.isPaused;
  return useMemo(() => ({ ready, isOpen, toggle }), [ready, isOpen, toggle]);
}

const NO_GROUPS: SidebarGroup[] = [];

/** The person's groups of one list: Chats, or one agent's chats. */
export function useSidebarGroups(area: SidebarArea, agentId: string | null = null) {
  const owner = useOwner();
  const query = useSidebarState(owner);
  const all = query.data?.groups ?? NO_GROUPS;
  const groups = useMemo(
    () => all.filter((g) => g.area === area && g.agentId === agentId),
    [all, area, agentId],
  );
  return {
    groups,
    /** False while the first answer is on its way, so a grouped chat never shows in its usual place first. */
    ready: owner === null || query.isFetched || query.isPaused,
    /** The API answered: groups can be changed (offline or on an older API they cannot). */
    available: query.data !== undefined,
  };
}

export type GroupChange =
  | { type: "rename"; id: string; name: string }
  | { type: "move"; id: string; beforeId: string | null }
  | { type: "delete"; id: string }
  | { type: "place"; chatId: string; groupId: string | null };

/** The groups as the server will leave them: what the sidebar draws while the request is on its way. */
export function groupsAfter(groups: readonly SidebarGroup[], change: GroupChange): SidebarGroup[] {
  switch (change.type) {
    case "rename":
      return groups.map((g) => (g.id === change.id ? { ...g, name: change.name } : g));
    case "delete":
      return groups.filter((g) => g.id !== change.id);
    case "move": {
      const moved = groups.find((g) => g.id === change.id);
      if (!moved) return [...groups];
      const rest = groups.filter((g) => g.id !== change.id);
      const at = rest.findIndex((g) => g.id === change.beforeId);
      rest.splice(at < 0 ? rest.length : at, 0, moved);
      return rest;
    }
    case "place":
      return groups.map((g) => {
        const held = g.conversationIds.includes(change.chatId);
        if (g.id === change.groupId) {
          return held ? g : { ...g, conversationIds: [...g.conversationIds, change.chatId] };
        }
        return held ? { ...g, conversationIds: g.conversationIds.filter((id) => id !== change.chatId) } : g;
      });
  }
}

/** Where a group goes: one place up or down, or to the place of the group it was dropped on; null = nowhere to go. */
export function moveTarget(
  groups: readonly SidebarGroup[],
  id: string,
  to: "up" | "down" | { onto: string },
): { beforeId: string | null } | null {
  const from = groups.findIndex((g) => g.id === id);
  const at = to === "up" ? from - 1 : to === "down" ? from + 1 : groups.findIndex((g) => g.id === to.onto);
  if (from < 0 || at < 0 || at >= groups.length || at === from) return null;
  return { beforeId: groups[at > from ? at + 1 : at]?.id ?? null };
}

const GROUP_CHANGES = "sidebar-groups";
const changingGroups = (qc: QueryClient) =>
  qc.isMutating({ predicate: (m) => m.options.scope?.id === GROUP_CHANGES });

/**
 * `sidebar.updated`: read again. While this browser still has group changes on their way, the answer would lack them and
 * undo what is drawn; the last of them reads again itself.
 */
export function applySidebarUpdated(qc: QueryClient): void {
  if (changingGroups(qc) === 0) void qc.invalidateQueries({ queryKey: sidebarKeys.all });
}

/** Renames, orders, deletes and fills groups: shown at once, taken back when the API refuses. */
export function useChangeSidebarGroups() {
  const qc = useQueryClient();
  const key = sidebarKeys.state(useOwner() ?? "");
  const setGroups = (groups: SidebarGroup[]) =>
    qc.setQueryData<SidebarState>(key, (prev) => prev && { ...prev, groups });
  return useMutation({
    mutationFn: (c: GroupChange) => {
      const schema = SidebarGroupList;
      switch (c.type) {
        case "rename":
          return api.patch(`/api/v1/me/sidebar/groups/${c.id}`, { body: { name: c.name }, schema });
        case "move":
          return api.patch(`/api/v1/me/sidebar/groups/${c.id}`, { body: { beforeId: c.beforeId }, schema });
        case "delete":
          return api.del(`/api/v1/me/sidebar/groups/${c.id}`, { schema });
        case "place":
          return api.put(`/api/v1/me/sidebar/placements/${c.chatId}`, {
            body: { groupId: c.groupId },
            schema,
          });
      }
    },
    // One at a time, in order: the last answer is then the last state.
    scope: { id: GROUP_CHANGES },
    onMutate: async (change) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<SidebarState>(key)?.groups;
      if (before) setGroups(groupsAfter(before, change));
      return { before };
    },
    onSuccess: ({ groups }) => {
      // A later change still waiting its turn is already drawn; its own answer brings the final state.
      if (changingGroups(qc) <= 1) setGroups(groups);
    },
    onError: (_err, _change, context) => {
      if (context?.before) setGroups(context.before);
    },
    // The events of these changes were left out meanwhile (`applySidebarUpdated`).
    onSettled: () => {
      if (changingGroups(qc) <= 1) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** Creates a group (last in its list), with a chat in it when it starts from one. */
export function useCreateSidebarGroup(area: SidebarArea, agentId: string | null = null) {
  const qc = useQueryClient();
  const key = sidebarKeys.state(useOwner() ?? "");
  return useMutation({
    mutationFn: ({ name, conversationId }: { name: string; conversationId?: string | undefined }) =>
      api.post("/api/v1/me/sidebar/groups", {
        body: {
          area,
          name,
          ...(agentId ? { agentId } : {}),
          ...(conversationId ? { conversationId } : {}),
        },
        schema: CreateSidebarGroupResponse,
      }),
    scope: { id: GROUP_CHANGES },
    onSuccess: async ({ groups }) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<SidebarState>(key, (prev) => prev && { ...prev, groups });
    },
    onSettled: () => {
      if (changingGroups(qc) <= 1) void qc.invalidateQueries({ queryKey: key });
    },
  });
}
