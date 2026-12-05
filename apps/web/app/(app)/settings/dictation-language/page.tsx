import { Languages } from "lucide-react";
import type { Metadata } from "next";
import { DictationLanguageCard } from "@/components/settings/dictation-language-card";
import { ModuleGate } from "@/components/shell/module-gate";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Dictation language" };

/**
 * Settings › Dictation language (07.13.1.1.5 D-03, ADR-0052): the language the member speaks when they dictate, or the
 * organization's default, or automatic detection. With the Dictation module off for the member (ADR-0024) the page
 * shows the module's off state instead; the API decides the preference itself with `dictation.use`.
 */
export default function SettingsDictationLanguagePage() {
  return (
    <ModuleGate module="dictation">
      <PageHeader
        title="Dictation language"
        icon={<Languages />}
        description="The language you speak when you dictate"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6 sm:py-8">
          <DictationLanguageCard />
        </div>
      </div>
    </ModuleGate>
  );
}
