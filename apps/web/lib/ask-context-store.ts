"use client";

import { CONTEXT_REFS_MAX } from "@ocw/contracts";
import { createContext, type SetStateAction, useCallback, useContext, useEffect, useState } from "react";
import { create, createStore, useStore } from "zustand";
import { type AskContext, formatContextParam } from "./open-context";

export function appendContext(previous: readonly AskContext[], more: readonly AskContext[]) {
  const seen = new Set<string>();
  return [...previous, ...more]
    .filter(({ ref }) => {
      const key = formatContextParam(ref);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, CONTEXT_REFS_MAX);
}

export function askContextBody(items: readonly AskContext[]) {
  return items.length ? { contextRefs: items.map((c) => c.ref) } : {};
}
export function canSuggestContext(personal: boolean, variant: string) {
  return personal && variant === "dock";
}

const empty: AskContext[] = [];
interface DockDraft {
  id: string | null;
  items: AskContext[];
  update: (id: string, next: SetStateAction<AskContext[]>) => void;
  read: (id: string) => AskContext[];
  retain: (id: string | null) => void;
}
/** The shell owns one draft so opening a thread or closing the phone sheet cannot discard its references. */
export function createDockContext() {
  return createStore<DockDraft>((set, get) => ({
    id: null,
    items: empty,
    read: (id) => (get().id === id ? get().items : empty),
    update: (id, next) => set({ id, items: typeof next === "function" ? next(get().read(id)) : next }),
    retain: (id) => {
      if (get().id !== id) set({ id, items: empty });
    },
  }));
}
export const DockContextDraft = createContext<ReturnType<typeof createDockContext> | null>(null);

// One in-memory handoff to the dock. Only that chat's composer consumes it, including when already mounted.
const requests = create<{ byChat: Map<string, AskContext[]> }>(() => ({ byChat: new Map() }));
/** A dropped source must stop naming itself even in a collapsed dock. Keep
 * each reference in place so the server still decides the intended post. */
export function forgetChannelLabels(draft: ReturnType<typeof createDockContext> | null, channelId: string) {
  const applies = ({ ref }: AskContext) => ref.kind !== "work_session" && ref.conversationId === channelId;
  const clear = (items: AskContext[]) =>
    items.map((item, i) => (applies(item) ? { ref: item.ref, label: `unavailable context ${i + 1}` } : item));
  const current = draft?.getState();
  if (current?.id && current.items.some(applies)) current.update(current.id, clear);
  const byChat = new Map(requests.getState().byChat);
  let changed = false;
  for (const [id, items] of byChat) {
    if (!items.some(applies)) continue;
    byChat.set(id, clear(items));
    changed = true;
  }
  if (changed) requests.setState({ byChat });
}

export function requestAskContext(id: string, item: AskContext) {
  const byChat = new Map(requests.getState().byChat);
  byChat.set(id, appendContext(byChat.get(id) ?? [], [item]));
  requests.setState({ byChat });
}
export function consumeAskContext(id: string) {
  const byChat = new Map(requests.getState().byChat);
  const items = byChat.get(id);
  if (!items) return [];
  byChat.delete(id);
  requests.setState({ byChat });
  return items;
}
export function useContextHandoff(
  id: string,
  enabled: boolean,
  composer: { current: { focus(): void } | null },
  persistInDock = false,
) {
  const shellDraft = useContext(DockContextDraft);
  const [local] = useState(createDockContext);
  const store = persistInDock && shellDraft ? shellDraft : local;
  const attached = useStore(store, (s) => s.read(id));
  const setAttached = useCallback(
    (next: SetStateAction<AskContext[]>) => store.getState().update(id, next),
    [id, store],
  );
  const waiting = requests((s) => (enabled ? s.byChat.get(id) : undefined));
  useEffect(() => {
    if (!waiting) return;
    const items = consumeAskContext(id);
    if (!items.length) return;
    setAttached((prev) => appendContext(prev, items));
    requestAnimationFrame(() => composer.current?.focus());
  }, [id, waiting, composer, setAttached]);
  return { attached, setAttached };
}
