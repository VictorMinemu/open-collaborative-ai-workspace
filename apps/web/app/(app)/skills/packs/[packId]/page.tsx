import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { PackPageContainer } from "@/components/skills/pack-page";

export const metadata: Metadata = { title: "Skill pack" };

/**
 * `/skills/packs/<packId>` (07.45 D-19): a built-in pack's page behind the Skills module. The container checks the id
 * shape before any request; an unknown pack shows the unavailable state.
 */
export default async function SkillPackRoute({ params }: { params: Promise<{ packId: string }> }) {
  const { packId } = await params;
  return (
    <ModuleGate module="skills">
      <Suspense>
        <PackPageContainer key={packId} packId={packId} />
      </Suspense>
    </ModuleGate>
  );
}
