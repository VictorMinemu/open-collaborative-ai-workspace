import type { Metadata } from "next";
import { Suspense } from "react";
import { AgentSection } from "@/components/agent/agent-section";

export const metadata: Metadata = { title: "My Alter" };

/**
 * `/agent`, `/agent/<botId>`, `/agent/<botId>/c/<chatId>`, `/agent/<botId>/new` and `/agent/c/<chatId>` (07.23 D-01,
 * UI-SPEC § Routes): one optional catch-all, resolved by `resolveAgentRoute` (ids only) inside the section.
 */
export default async function AgentPage({ params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  return (
    <Suspense>
      <AgentSection slug={slug} />
    </Suspense>
  );
}
