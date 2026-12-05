import { Mic } from "lucide-react";
import type { Metadata } from "next";
import { DictationSettingsCard } from "@/components/settings/dictation-settings";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Dictation" };

/**
 * Settings › Dictation (07.13.1.1.5 D-01, D-02, ADR-0052): the organization's speech-to-text engine, for callers holding
 * `provider.manage`. No module gate: an admin configures the organization even with the Dictation module off for
 * themselves; the API decides every read and write on its own.
 */
export default function SettingsDictationPage() {
  return (
    <>
      <PageHeader title="Dictation" icon={<Mic />} description="Speech to text in every message box" />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6 sm:py-8">
          <DictationSettingsCard />
        </div>
      </div>
    </>
  );
}
