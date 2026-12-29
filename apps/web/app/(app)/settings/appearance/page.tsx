import { Palette } from "lucide-react";
import type { Metadata } from "next";
import { AppearanceSettings } from "@/components/settings/appearance/appearance-settings";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Appearance" };

/** Settings › Appearance (ADR-0163): how the app looks for the person. */
export default function AppearanceSettingsPage() {
  return (
    <>
      <PageHeader
        title="Appearance"
        icon={<Palette />}
        description="Only for you, on every computer you sign in to"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-9 px-4 py-6 sm:px-6 sm:py-8">
          <AppearanceSettings />
        </div>
      </div>
    </>
  );
}
