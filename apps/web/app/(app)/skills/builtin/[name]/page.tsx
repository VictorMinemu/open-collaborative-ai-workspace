import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { BuiltinSkillContainer } from "@/components/skills/skills-containers";

export const metadata: Metadata = { title: "Skill" };

/** `/skills/builtin/<name>?tab=overview|files&path=` (07.27 D-16): a skill shipped with OCW, read only. */
export default async function BuiltinSkillRoute({ params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  return (
    <ModuleGate module="skills">
      <Suspense>
        <BuiltinSkillContainer key={name} name={name} />
      </Suspense>
    </ModuleGate>
  );
}
