import { Users } from "lucide-react";
import type { Metadata } from "next";
import { PeopleTrustSettings } from "@/components/settings/people-trust-settings";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Requests from people" };

/** Settings › Requests from people (ADR-0151): what the member's agent does with each colleague's requests. */
export default function SettingsPeoplePage() {
  return (
    <>
      <PageHeader
        title="Requests from people"
        icon={<Users />}
        description="What your agent does when a colleague asks something"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6 sm:py-8">
          <PeopleTrustSettings />
        </div>
      </div>
    </>
  );
}
