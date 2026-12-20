import { Globe } from "lucide-react";
import type { Metadata } from "next";
import { WebSearchContainer } from "@/components/settings/web-search/web-search-container";
import { PageHeader } from "@/components/shell/page-header";

export const metadata: Metadata = { title: "Web search" };

export default function WebSearchPage() {
  return (
    <>
      <PageHeader
        icon={<Globe />}
        title="Web search"
        description="How bots and AI chats search and read the web"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <WebSearchContainer />
      </div>
    </>
  );
}
