import { TextSearch } from "lucide-react";
import type { Metadata } from "next";
import { SearchSettingsContainer } from "@/components/settings/search/search-settings-container";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Search" };

export default function SearchSettingsPage() {
  return (
    <>
      <PageHeader
        icon={<TextSearch />}
        title="Search"
        description="How people and bots find things inside the workspace"
      />
      <section
        aria-label="Search settings"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: This scroll region can have no enabled controls while indexing.
        tabIndex={0}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <SearchSettingsContainer />
      </section>
    </>
  );
}
