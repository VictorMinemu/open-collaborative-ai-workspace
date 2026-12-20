"use client";

import type { PersonalAgent } from "@ocw/contracts";
import { useEffect, useState } from "react";
import { pickAgent } from "@/components/agent/model";

export interface QuickBridge {
  openInApp(conversationId: string): Promise<void>;
  hide(): Promise<void>;
  setSize(size: "compact" | "expanded"): Promise<void>;
}
declare global {
  interface Window {
    ocwQuick?: QuickBridge;
  }
}
export function useQuickBridge() {
  const [bridge, setBridge] = useState<QuickBridge | null>(null);
  useEffect(() => setBridge(window.ocwQuick ?? null), []);
  return bridge;
}

export const QUICK_AGENT_KEY = "ocw.quick.agent";
export const windowQuick = (path: string, param: string | null) =>
  path === "/agent/quick" && param === "quick";
export const quickEscape = (key: string, prevented: boolean, popup: boolean) =>
  key === "Escape" && !prevented && !popup;
export function pickQuickAgent<T extends Pick<PersonalAgent, "id" | "name" | "status">>(
  agents: readonly T[],
  last: string | null,
) {
  return pickAgent(
    agents.filter((a) => a.status !== "disabled"),
    last,
  );
}
export function lastQuickAgent() {
  try {
    return window.localStorage.getItem(QUICK_AGENT_KEY);
  } catch {
    return null;
  }
}
export function rememberQuickAgent(id: string) {
  try {
    window.localStorage.setItem(QUICK_AGENT_KEY, id);
  } catch {
    /* The picker also works when storage is disabled. */
  }
}
