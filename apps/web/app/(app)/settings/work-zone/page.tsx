import { SquareTerminal } from "lucide-react";
import type { Metadata } from "next";
import { WorkZonePreferencesCard } from "@/components/settings/work-zone-preferences-card";
import { ModuleGate } from "@/components/shell/module-gate";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Work Zone" };

/**
 * Settings › Work Zone (07.13.1.1.3 D-05, ADR-0050): the member's own start preference, the mode the New session dialog
 * opens on and whether their last used mode wins. With the Work Zone module off for the member (07.3, ADR-0024) the page
 * shows the module's off state instead; the API decides the preference itself with `work_session.create`.
 */
export default function SettingsWorkZonePage() {
  return (
    <ModuleGate module="work_zone">
      <PageHeader
        title="Work Zone"
        icon={<SquareTerminal />}
        description="How your new Work Zone sessions start"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6 sm:py-8">
          <WorkZonePreferencesCard />
        </div>
      </div>
    </ModuleGate>
  );
}
