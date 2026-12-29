"use client";

import { useMemo } from "react";
import { useSidebarSections } from "@/lib/sidebar-state";

/**
 * Which sections, projects and repositories of the Work Zone sidebar are collapsed (UI-SPEC § 2, D-01; ADR-0159): the
 * person's own choice, on every device. Everything starts collapsed except Needs you.
 */

const FIXED: ReadonlySet<string> = new Set(["needs", "personal", "settled"]);

/** The stored section (`SidebarSectionKey`) of a key of the model: a department goes by its bare id there. */
export const sectionKeyOf = (key: string): string =>
  FIXED.has(key) || key.startsWith("project:") || key.startsWith("repo:") ? `wz:${key}` : `wz:unit:${key}`;

export function useSidebarCollapse(): {
  /** False until the person's choices are known. */
  ready: boolean;
  collapsed: { has(key: string): boolean };
  toggle: (key: string) => void;
} {
  const { ready, isOpen, toggle } = useSidebarSections();
  return useMemo(
    () => ({
      ready,
      collapsed: { has: (key) => !isOpen(sectionKeyOf(key)) },
      toggle: (key) => toggle(sectionKeyOf(key)),
    }),
    [ready, isOpen, toggle],
  );
}
