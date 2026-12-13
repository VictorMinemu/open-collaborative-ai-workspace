"use client";

import { Import, Plus, Puzzle } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import type { SkillTabKey } from "@/lib/skills-model";
import { SkillsTabs } from "./skills-tabs";

/**
 * The words of the Skills section and its Export dialog (07.27 UI-SPEC § 1, § 8.6 and the Copywriting contract). The
 * row's scope, state and badge words live in `lib/skills-model.ts` and the plan 09 primitives; the Import page's in
 * `IMPORT_SKILLS_COPY`.
 */
export const SKILLS_COPY = {
  title: "Skills",
  description: "Ways of working your agents, Work Zone and AI chats can follow",
  newSkill: "New skill",
  import: "Import",
  search: "Search skills",
  more: "More",
  exportSkills: "Export skills…",
  count: (n: number) => (n === 1 ? "1 skill" : `${n.toLocaleString("en-US")} skills`),
  noMatch: (q: string) => `No skills match “${q}”.`,
  showMore: "Show more",
  loadError: "Couldn't load skills.",
  group: (title: string, n: number) => `${title} · ${n.toLocaleString("en-US")}`,
  // Rows (S1, U-35, § 4.4)
  byYou: "by you",
  by: (name: string) => `by ${name}`,
  sharedBy: (name: string) => `Shared by ${name}`,
  sharedWith: (n: number) => `Shared with ${n.toLocaleString("en-US")}`,
  rejected: "You rejected this",
  sharedIt: (person: string, age: string) => `${person} shared it ${age}`,
  install: "Install",
  reject: "Reject",
  installTitle: (title: string) => `Install ${title}`,
  rejectTitle: (title: string) => `Reject ${title}`,
  // Empty states (§ 1.5)
  mineTitle: "No skills of your own yet",
  mineBody:
    "A skill teaches your agents how you do something: a report, an email, a review. Write one, or ask your agent “Make a skill from this.”",
  noCreate:
    "Your organization doesn't let you create skills. You can still install the ones shared with you.",
  explore: "Explore",
  sharedTitle: "Nothing shared with you yet",
  sharedBody: "When someone shares a skill with you, it shows here with an offer to install it.",
  noTeamTitle: "You're not in a team yet",
  noTeamBody: "Skills published to your teams show here.",
  teamTitle: "No team skills yet",
  companyTitle: "No company skills yet",
  publisherBody: "Publish one of your skills from its Access tab.",
  readerBody: "When a lead or an admin publishes one, it shows here.",
  exploreTitle: "Nothing new to explore",
  exploreBody: "You've installed every skill you can use.",
  // Export (§ 8.6)
  exportTitle: "Export skills",
  exportLead: "Downloads a ZIP with one folder per skill, the layout",
  exportLeadTool: "npx skills",
  exportLeadEnd: "reads.",
  exportAll: "All on this tab",
  exportCap: "Up to 50 skills at a time.",
  exportDownload: "Download ZIP",
  exportDownloading: "Downloading…",
  exportSelected: (k: number, n: number) => `${k} of ${n} selected`,
} as const;

/**
 * `/skills` (07.27 D-15, D-17; UI-SPEC § 1.2, U-4): the Teams page frame. The band with Import and New skill (both
 * hidden without `skill.create`, cosmetic: the server decides; 44 px icon buttons below 640 with their names), the five
 * tabs, and the active tab's scroller holding `children` (the `SkillList`). Data and acts come in as props (plan 33).
 */
export function SkillsPage({
  tab,
  onTabChange,
  offers,
  canCreate,
  importHref,
  onNew,
  children,
}: {
  tab: SkillTabKey;
  onTabChange: (tab: SkillTabKey) => void;
  /** Open offers, shown on the Shared tab. */
  offers: number;
  /** The viewer holds `skill.create` (hides Import and New skill otherwise). */
  canCreate: boolean;
  importHref: string;
  onNew: () => void;
  children: ReactNode;
}) {
  return (
    <div data-testid="skills-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title={SKILLS_COPY.title}
        icon={<Puzzle />}
        description={SKILLS_COPY.description}
        actions={
          canCreate ? (
            <>
              <Button
                variant="outline"
                size="sm"
                aria-label={SKILLS_COPY.import}
                data-testid="skills-import"
                render={<Link href={importHref} />}
                nativeButton={false}
                className="max-sm:size-11 max-sm:px-0"
              >
                <Import aria-hidden />
                <span className="max-sm:sr-only">{SKILLS_COPY.import}</span>
              </Button>
              <Button
                size="sm"
                aria-label={SKILLS_COPY.newSkill}
                data-testid="skills-new"
                onClick={onNew}
                className="max-sm:size-11 max-sm:px-0"
              >
                <Plus aria-hidden />
                <span className="max-sm:sr-only">{SKILLS_COPY.newSkill}</span>
              </Button>
            </>
          ) : null
        }
      />
      <SkillsTabs value={tab} onValueChange={onTabChange} offers={offers}>
        <div className="mx-auto grid w-full max-w-4xl gap-6 px-4 py-6 sm:px-6">{children}</div>
      </SkillsTabs>
    </div>
  );
}
