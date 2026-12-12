"use client";

import { Building2, Plus, Puzzle, Share2, UsersRound } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ModuleOff } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import type { SkillTabKey } from "@/lib/skills-model";
import { SKILLS_COPY } from "./skills-page";

/**
 * What a tab says when it lists nothing (07.27 UI-SPEC § 1.5), in the § 1.5 words: My skills (New skill and Explore,
 * or why the person can't create), Shared with me, Team (not in a team, or nothing published there), Company, Explore,
 * a search with no match (`role="status"`), and the module turned off (`ModuleOff`, the existing frame). Whether the
 * person may create or publish is the server's answer; this only picks the sentence.
 */
export type SkillsEmptyReason = "none" | "no_team" | "no_create" | "search" | "module_off";

export function SkillsEmpty({
  tab,
  reason,
  query,
  canCreate,
  canPublish,
  onNew,
  onExplore,
}: {
  tab: SkillTabKey;
  reason: SkillsEmptyReason;
  query?: string;
  /** The viewer holds `skill.create`. */
  canCreate: boolean;
  /** The viewer may publish to this tab's scope (Team / Company words). */
  canPublish: boolean;
  onNew?: () => void;
  onExplore?: () => void;
}) {
  if (reason === "module_off") return <ModuleOff module="skills" />;
  if (reason === "search") {
    return (
      <p role="status" className="py-8 text-center text-[13px] text-muted-foreground">
        {SKILLS_COPY.noMatch((query ?? "").trim())}
      </p>
    );
  }

  const exploreButton = onExplore ? (
    <Button variant="outline" onClick={onExplore} className="max-lg:h-11">
      {SKILLS_COPY.explore}
    </Button>
  ) : null;

  switch (tab) {
    case "mine": {
      const creates = canCreate && reason !== "no_create";
      return (
        <EmptyState
          icon={Puzzle}
          title={SKILLS_COPY.mineTitle}
          description={creates ? SKILLS_COPY.mineBody : SKILLS_COPY.noCreate}
          className="py-10"
        >
          {creates && onNew ? (
            <Button onClick={onNew} className="max-lg:h-11">
              <Plus aria-hidden />
              {SKILLS_COPY.newSkill}
            </Button>
          ) : null}
          {exploreButton}
        </EmptyState>
      );
    }
    case "shared":
      return (
        <EmptyState icon={Share2} title={SKILLS_COPY.sharedTitle} description={SKILLS_COPY.sharedBody} />
      );
    case "team":
      return reason === "no_team" ? (
        <EmptyState icon={UsersRound} title={SKILLS_COPY.noTeamTitle} description={SKILLS_COPY.noTeamBody} />
      ) : (
        <EmptyState
          icon={UsersRound}
          title={SKILLS_COPY.teamTitle}
          description={canPublish ? SKILLS_COPY.publisherBody : SKILLS_COPY.readerBody}
        />
      );
    case "company":
      return (
        <EmptyState
          icon={Building2}
          title={SKILLS_COPY.companyTitle}
          description={canPublish ? SKILLS_COPY.publisherBody : SKILLS_COPY.readerBody}
        />
      );
    case "explore":
      return (
        <EmptyState icon={Puzzle} title={SKILLS_COPY.exploreTitle} description={SKILLS_COPY.exploreBody} />
      );
  }
}
