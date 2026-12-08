"use client";

import type { ReactNode } from "react";
import { HrShell } from "@/components/hr/hr-shell";
import { ModuleGate } from "@/components/shell/module-gate";

/**
 * The HR area (Phase 07.19, D-01, D-31, ADR-0054). The header and the tabs live in the layout so they stay put between
 * tabs; the pages only declare the routes. A member whose HR module is off sees the in-place off state, live.
 */
export default function HrLayout({ children }: { children: ReactNode }) {
  return (
    <ModuleGate module="hr">
      <HrShell>{children}</HrShell>
    </ModuleGate>
  );
}
