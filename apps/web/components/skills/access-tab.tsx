"use client";

import {
  type SkillAccessView,
  type SkillDeleteReason,
  type SkillGrantLevel,
  type SkillGrantView,
  type SkillRuleView,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { Archive, ArchiveRestore, Lock, Send, Share2, Trash2 } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Button } from "@/components/ui/button";
import { scopeWords } from "@/lib/skills-model";
import { formatDate } from "@/lib/utils";
import { GrantRow } from "./grant-row";
import { DELETE_REASON_WORDS } from "./skill-header";

/**
 * The Access tab (maintainers; 07.27 D-05, D-16, D-18, D-19, D-26; UI-SPEC § 2.10, § 2.8): the scope and who
 * maintains it, the shares of a personal skill, the required rules of a scoped one, and the danger zone. Rendered
 * from the `GET /skills/:id/access` answer the container passes; every act is a callback (dialogs are the container's).
 */

export const ACCESS_TAB_COPY = {
  scope: "Scope",
  shared: "Shared with",
  required: "Required",
  danger: "Danger zone",
  personal: "Personal. Only you and the people you share it with can use it.",
  publish: "Publish…",
  publishReason: "You can publish to teams you lead, your projects or, if you're an admin, the company.",
  scoped: (chip: string, published: { at: string; by: string } | null) =>
    published ? `${chip}. Published ${formatDate(published.at)} by ${published.by}.` : `${chip}.`,
  maintainedTeam: (owner: string, unit: string) => `Maintained by ${owner}, the leads of ${unit} and admins.`,
  maintainedCompany: (owner: string) => `Maintained by ${owner} and admins.`,
  maintainedProject: (owner: string) =>
    `Maintained by ${owner}, the project's creator and the people who manage it.`,
  maintainedOcw: "Published by Tandem. Admins can require it or archive it.",
  grantsCount: (n: number) => `${n} of ${STORE_SKILL_LIMITS.shareGrantees}`,
  share: "Share…",
  noGrants: "Not shared. Share it to offer it to people or teams.",
  publishFirst: "To require it, publish it to a team or the company first.",
  rule: (rule: SkillRuleView) =>
    `Required for ${rule.target.kind === "org" ? "the company" : rule.target.unitName} · ${
      rule.pinned ? `version ${rule.pinned.version}` : "follows stable"
    }`,
  since: (rule: SkillRuleView) => `since ${formatDate(rule.createdAt)} by ${rule.createdBy.name}`,
  editRule: "Edit…",
  stopRule: "Stop requiring…",
  require: "Require it…",
  archive: "Archive…",
  restore: "Restore",
  delete: "Delete…",
} as const;

export interface AccessTabProps {
  access: SkillAccessView;
  ownerName: string;
  /** The skill's owner (levels and removals of grants). */
  isOwner: boolean;
  archived: boolean;
  canShare: boolean;
  canPublish: boolean;
  /** Overrides the default reason Publish… is unavailable. */
  publishReason?: string;
  /** `skill.enforce` somewhere in the skill's scope. */
  canRequire: boolean;
  canArchive: boolean;
  canDelete: boolean;
  deleteReason?: SkillDeleteReason;
  onShare: () => void;
  onPublish: () => void;
  onRequire: () => void;
  onEditRule: (rule: SkillRuleView) => void;
  onStopRule: (rule: SkillRuleView) => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onGrantLevel: (grant: SkillGrantView, level: SkillGrantLevel) => void;
  onGrantRemove: (grant: SkillGrantView) => void;
}

function Section({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid content-start gap-2">
      <h2 id={id} className="font-semibold text-[13px]">
        {title}
      </h2>
      {children}
    </section>
  );
}

const ACT = "w-fit max-lg:h-11";
const REASON = "text-muted-foreground text-xs";

export function AccessTab({
  access,
  ownerName,
  isOwner,
  archived,
  canShare,
  canPublish,
  publishReason,
  canRequire,
  canArchive,
  canDelete,
  deleteReason,
  onShare,
  onPublish,
  onRequire,
  onEditRule,
  onStopRule,
  onArchive,
  onRestore,
  onDelete,
  onGrantLevel,
  onGrantRemove,
}: AccessTabProps) {
  const { scope } = access;
  const personal = scope.kind === "personal";
  // A catalog skill (07.45 D-20) is never deleted: Archive and Required stay with its maintainers.
  const catalog = scope.kind === "ocw";
  const chip = scopeWords(scope.kind, { unitName: scope.unitName, projectName: scope.projectName }).chip;
  const maintained =
    scope.kind === "team"
      ? ACCESS_TAB_COPY.maintainedTeam(ownerName, scope.unitName ?? chip)
      : scope.kind === "company"
        ? ACCESS_TAB_COPY.maintainedCompany(ownerName)
        : scope.kind === "project"
          ? ACCESS_TAB_COPY.maintainedProject(ownerName)
          : catalog
            ? ACCESS_TAB_COPY.maintainedOcw
            : null;
  const reason = deleteReason ?? (personal ? "installed_by_others" : "scoped");
  const publishWhy = publishReason ?? ACCESS_TAB_COPY.publishReason;
  const ids = useId();
  const publishReasonId = `${ids}-publish`;
  const deleteReasonId = `${ids}-delete`;

  return (
    <div data-testid="skill-access" className="grid max-w-3xl gap-8">
      <Section title={ACCESS_TAB_COPY.scope} id="skill-access-scope">
        {personal ? (
          <>
            <p className="text-[13px]">{ACCESS_TAB_COPY.personal}</p>
            <Button
              variant="outline"
              size="sm"
              data-testid="skill-publish"
              aria-disabled={!canPublish}
              aria-describedby={canPublish ? undefined : publishReasonId}
              onClick={() => {
                if (canPublish) onPublish();
              }}
              className={ACT}
            >
              <Send aria-hidden />
              {ACCESS_TAB_COPY.publish}
            </Button>
            {canPublish ? null : (
              <p id={publishReasonId} className={REASON}>
                {publishWhy}
              </p>
            )}
          </>
        ) : (
          <>
            <p className="text-[13px]">
              {ACCESS_TAB_COPY.scoped(
                chip,
                access.published ? { at: access.published.at, by: access.published.by.name } : null,
              )}
            </p>
            {maintained ? <p className={REASON}>{maintained}</p> : null}
          </>
        )}
      </Section>

      {personal ? (
        <Section title={ACCESS_TAB_COPY.shared} id="skill-access-shared">
          <div className="flex items-center gap-3">
            <span className={REASON}>{ACCESS_TAB_COPY.grantsCount(access.grants.length)}</span>
            {canShare ? (
              <Button
                variant="outline"
                size="sm"
                data-testid="skill-access-share"
                onClick={onShare}
                className={ACT}
              >
                <Share2 aria-hidden />
                {ACCESS_TAB_COPY.share}
              </Button>
            ) : null}
          </div>
          {access.grants.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{ACCESS_TAB_COPY.noGrants}</p>
          ) : (
            <ul data-testid="skill-grants" className="divide-y rounded-xl border">
              {access.grants.map((g) => (
                <GrantRow
                  key={g.id}
                  grant={g}
                  isOwner={isOwner}
                  onLevel={(level) => onGrantLevel(g, level)}
                  onRemove={() => onGrantRemove(g)}
                />
              ))}
            </ul>
          )}
        </Section>
      ) : null}

      {personal || canRequire || access.rules.length > 0 ? (
        <Section title={ACCESS_TAB_COPY.required} id="skill-access-required">
          {personal ? (
            <p className="text-[13px] text-muted-foreground">{ACCESS_TAB_COPY.publishFirst}</p>
          ) : (
            <>
              {access.rules.length > 0 ? (
                <ul className="divide-y rounded-xl border">
                  {access.rules.map((rule) => (
                    <li
                      key={rule.id}
                      data-testid="skill-rule"
                      className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2"
                    >
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="text-[13px]">{ACCESS_TAB_COPY.rule(rule)}</span>
                        <span className={REASON}>{ACCESS_TAB_COPY.since(rule)}</span>
                      </span>
                      {rule.canChange ? (
                        <span className="flex shrink-0 items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid="skill-rule-edit"
                            onClick={() => onEditRule(rule)}
                            className="max-lg:h-11"
                          >
                            {ACCESS_TAB_COPY.editRule}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid="skill-rule-stop"
                            onClick={() => onStopRule(rule)}
                            className="max-lg:h-11"
                          >
                            {ACCESS_TAB_COPY.stopRule}
                          </Button>
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {canRequire ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="skill-require"
                  onClick={onRequire}
                  className={ACT}
                >
                  <Lock aria-hidden />
                  {ACCESS_TAB_COPY.require}
                </Button>
              ) : null}
            </>
          )}
        </Section>
      ) : null}

      <Section title={ACCESS_TAB_COPY.danger} id="skill-access-danger">
        <div className="flex flex-wrap items-start gap-2">
          {canArchive && !archived ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="skill-access-archive"
              onClick={onArchive}
              className={ACT}
            >
              <Archive aria-hidden />
              {ACCESS_TAB_COPY.archive}
            </Button>
          ) : null}
          {canArchive && archived ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="skill-access-restore"
              onClick={onRestore}
              className={ACT}
            >
              <ArchiveRestore aria-hidden />
              {ACCESS_TAB_COPY.restore}
            </Button>
          ) : null}
          {catalog ? null : (
            <Button
              variant="outline"
              size="sm"
              data-testid="skill-access-delete"
              aria-disabled={!canDelete}
              aria-describedby={canDelete ? undefined : deleteReasonId}
              onClick={() => {
                if (canDelete) onDelete();
              }}
              className={canDelete ? `${ACT} text-destructive` : `${ACT} text-muted-foreground`}
            >
              <Trash2 aria-hidden />
              {ACCESS_TAB_COPY.delete}
            </Button>
          )}
        </div>
        {canDelete || catalog ? null : (
          <p id={deleteReasonId} className={REASON}>
            {DELETE_REASON_WORDS[reason]}
          </p>
        )}
      </Section>
    </div>
  );
}
