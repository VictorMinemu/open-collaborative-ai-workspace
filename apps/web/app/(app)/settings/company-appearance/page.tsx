import { Palette } from "lucide-react";
import type { Metadata } from "next";
import { CompanyAppearanceSettings } from "@/components/settings/appearance/company-appearance-settings";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Company appearance" };

/** Settings › Company appearance (ADR-0163, admins): how the app looks by default for everyone. */
export default function CompanyAppearanceSettingsPage() {
  return (
    <>
      <PageHeader
        title="Company appearance"
        icon={<Palette />}
        description="What everyone sees until they choose their own"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-9 px-4 py-6 sm:px-6 sm:py-8">
          <CompanyAppearanceSettings />
        </div>
      </div>
    </>
  );
}
