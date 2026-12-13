"use client";

import type { SkillFinding, SkillPublishTarget, UnitKind } from "@ocw/contracts";
import { CircleCheck, CircleX, Send, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { KindIcon } from "@/components/organization/unit-meta";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { findingSentence } from "@/lib/skills-model";
import { cn } from "@/lib/utils";
import { TOUCH } from "./save-version-dialog";

/**
 * 07.27 (D-26, D-27; UI-SPEC § 6.1, § 6.2; S3, U-28): Publish a personal skill to a team, the company or a project, or
 * Promote a candidate to stable (the same dialog without Where). Only targets the viewer may publish to are offered
 * (the server's access answer). The checks say what the scan and the flags found; outside content or a name already
 * taken there blocks Send for review, with the reason under the footer. One sentence says who reviews it; when the
 * viewer is the only one with the right, the act names the review itself (self-review is
 * recorded). Findings are code sentences with a path and a line, never a value. Presentational.
 */

export interface PublishTargets {
  units: readonly { id: string; name: string; kind: UnitKind }[];
  projects: readonly { id: string; name: string }[];
  company: boolean;
}

export interface PublishChecks {
  /** Blocking findings on the version (a saved version has none; kept for safety). */
  blocking: number;
  warnings: readonly SkillFinding[];
  /** The version came from outside content and is not marked reviewed (D-12). */
  outside: boolean;
  /** The chosen target already has a skill with this name. */
  nameClash?: { target: string; name: string } | null;
}

export interface PublishDialogProps {
  open: boolean;
  mode: "publish" | "promote";
  title: string;
  /** The version sent for review. */
  version: string;
  /** Promote: the scope's words ("Team · Sales", "Company"). */
  scopeWords?: string;
  /** Publish: where the viewer may publish. */
  targets?: PublishTargets;
  checks: PublishChecks;
  reviewers: { count: number; selfOnly: boolean };
  pending: boolean;
  error?: string | null;
  /** A target was chosen (the container asks for its name clash). */
  onTarget?: (target: SkillPublishTarget) => void;
  onSend: (target?: SkillPublishTarget) => void;
  onOpenChange: (open: boolean) => void;
}

type Where = "unit" | "org" | "project";

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** "{path}, line {n}: {finding}" (the review sheet's form). */
export function warningLine(f: SkillFinding): string {
  const sentence = findingSentence(f.code);
  return f.line ? `${f.path}, line ${f.line}: ${sentence}` : `${f.path}: ${sentence}`;
}

/** The reviewer line (§ 6.1). */
export function reviewerLine(reviewers: { count: number; selfOnly: boolean }): string {
  return reviewers.selfOnly
    ? "You're the only one who can review it here. You'll review it yourself, and it's recorded as self-reviewed."
    : `${plural(reviewers.count, "person", "people")} can review it.`;
}

/** The S3 sentence for a publish target: who keeps maintaining it there. */
export function publishSentence(version: string, where: Where | null, unitName: string | null): string {
  const lead = `A reviewer checks ${version} before it's published. You stay its owner;`;
  if (where === "unit" && unitName) return `${lead} the leads of ${unitName} and admins can change it too.`;
  if (where === "project")
    return `${lead} the project's creator and the people who manage it can change it too.`;
  return `${lead} admins can change it too.`;
}

function firstWhere(targets: PublishTargets | undefined): {
  where: Where | null;
  unitId: string | null;
  projectId: string | null;
} {
  const unitId = targets?.units[0]?.id ?? null;
  const projectId = targets?.projects[0]?.id ?? null;
  const where: Where | null = unitId ? "unit" : targets?.company ? "org" : projectId ? "project" : null;
  return { where, unitId, projectId };
}

function targetOf(
  where: Where | null,
  unitId: string | null,
  projectId: string | null,
): SkillPublishTarget | null {
  if (where === "unit" && unitId) return { kind: "unit", unitId };
  if (where === "org") return { kind: "org" };
  if (where === "project" && projectId) return { kind: "project", projectId };
  return null;
}

function Check({ icon, children }: { icon: "ok" | "warn" | "block"; children: ReactNode }) {
  const Icon = icon === "ok" ? CircleCheck : icon === "warn" ? TriangleAlert : CircleX;
  return (
    <li className="flex items-start gap-2 text-[13px]">
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0",
          icon === "ok" && "text-emerald-700 dark:text-emerald-300",
          icon === "warn" && "text-amber-700 dark:text-amber-300",
          icon === "block" && "text-destructive",
        )}
      />
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function WhereCard({
  name,
  checked,
  label,
  disabled,
  onChoose,
  children,
}: {
  name: string;
  checked: boolean;
  label: string;
  disabled: boolean;
  onChoose: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid gap-2 rounded-lg border px-3 py-2.5 transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40",
        checked ? "border-primary/50 bg-primary/5" : "hover:bg-accent/40",
      )}
    >
      <label className="flex min-h-7 cursor-pointer items-center gap-2 text-sm max-lg:min-h-11">
        <input
          type="radio"
          name={name}
          checked={checked}
          disabled={disabled}
          onChange={onChoose}
          className="size-4 shrink-0 accent-primary"
        />
        <span className="font-medium">{label}</span>
      </label>
      {children}
    </div>
  );
}

export function PublishDialog({
  open,
  mode,
  title,
  version,
  scopeWords,
  targets,
  checks,
  reviewers,
  pending,
  error,
  onTarget,
  onSend,
  onOpenChange,
}: PublishDialogProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const first = firstWhere(targets);
  const [where, setWhere] = useState<Where | null>(first.where);
  const [unitId, setUnitId] = useState<string | null>(first.unitId);
  const [projectId, setProjectId] = useState<string | null>(first.projectId);
  const [showWarnings, setShowWarnings] = useState(false);
  const promote = mode === "promote";
  const target = promote ? null : targetOf(where, unitId, projectId);

  // The first target's name clash (later choices ask when they are made).
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once per open; choices call onTarget themselves.
  useEffect(() => {
    if (open && target) onTarget?.(target);
  }, [open]);

  if (!open) return null;

  const choose = (next: SkillPublishTarget | null) => {
    if (next) onTarget?.(next);
  };
  const reasonId = `skill-publish-reason-${uid}`;
  const warningsId = `skill-publish-warnings-${uid}`;
  const noTarget = !promote && target === null;
  const reasons: string[] = [];
  if (checks.blocking > 0) reasons.push("Fix the blocking findings first.");
  if (checks.outside) reasons.push("Outside content: mark it reviewed first.");
  if (checks.nameClash)
    reasons.push(
      `${checks.nameClash.target} already has a skill named “${checks.nameClash.name}”. Rename yours first.`,
    );
  if (noTarget)
    reasons.push("You can publish to teams you lead, your projects or, if you're an admin, the company.");
  const blocked = reasons.length > 0;
  const unitName = targets?.units.find((u) => u.id === unitId)?.name ?? null;
  const label = reviewers.selfOnly
    ? promote
      ? "Review and promote"
      : "Review and publish"
    : "Send for review";
  const unitItems = (targets?.units ?? []).map((u) => ({ value: u.id, label: u.name }));
  const projectItems = (targets?.projects ?? []).map((p) => ({ value: p.id, label: p.name }));

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && onOpenChange(false)}>
      <DialogContent data-testid="skill-publish-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">
            {promote ? `Promote ${version} to stable?` : `Publish “${title}”`}
          </DialogTitle>
          <DialogDescription className="text-[13px]">
            {promote
              ? `Once approved, everyone who follows stable in ${scopeWords ?? "this scope"} gets ${version}.`
              : "Members can install it there, and leads or admins can require it."}
          </DialogDescription>
        </DialogHeader>

        {promote || noTarget ? null : (
          <section className="grid gap-2" aria-labelledby={`${uid}-where`}>
            <h3
              id={`${uid}-where`}
              className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
            >
              Where
            </h3>
            {
              <div role="radiogroup" aria-labelledby={`${uid}-where`} className="grid gap-2">
                {targets && targets.units.length > 0 ? (
                  <WhereCard
                    name={`${uid}-where`}
                    checked={where === "unit"}
                    label="A team"
                    disabled={pending}
                    onChoose={() => {
                      setWhere("unit");
                      choose(targetOf("unit", unitId, projectId));
                    }}
                  >
                    <Select
                      items={unitItems}
                      value={unitId}
                      disabled={pending}
                      onValueChange={(v) => {
                        if (typeof v !== "string") return;
                        setUnitId(v);
                        setWhere("unit");
                        choose({ kind: "unit", unitId: v });
                      }}
                    >
                      <SelectTrigger
                        data-testid="skill-publish-unit"
                        aria-label="Team"
                        className="max-lg:h-11"
                      />
                      <SelectContent className="max-h-72 overflow-y-auto">
                        {targets.units.map((u) => (
                          <SelectItem key={u.id} value={u.id} className="max-md:min-h-11">
                            <span className="flex min-w-0 items-center gap-2">
                              <KindIcon kind={u.kind} size="sm" />
                              <span className="truncate">{u.name}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </WhereCard>
                ) : null}
                {targets?.company ? (
                  <WhereCard
                    name={`${uid}-where`}
                    checked={where === "org"}
                    label="The company"
                    disabled={pending}
                    onChoose={() => {
                      setWhere("org");
                      choose({ kind: "org" });
                    }}
                  />
                ) : null}
                {targets && targets.projects.length > 0 ? (
                  <WhereCard
                    name={`${uid}-where`}
                    checked={where === "project"}
                    label="A project"
                    disabled={pending}
                    onChoose={() => {
                      setWhere("project");
                      choose(targetOf("project", unitId, projectId));
                    }}
                  >
                    <Select
                      items={projectItems}
                      value={projectId}
                      disabled={pending}
                      onValueChange={(v) => {
                        if (typeof v !== "string") return;
                        setProjectId(v);
                        setWhere("project");
                        choose({ kind: "project", projectId: v });
                      }}
                    >
                      <SelectTrigger
                        data-testid="skill-publish-project"
                        aria-label="Project"
                        className="max-lg:h-11"
                      />
                      <SelectContent className="max-h-72 overflow-y-auto">
                        {targets.projects.map((p) => (
                          <SelectItem key={p.id} value={p.id} className="max-md:min-h-11">
                            <span className="flex min-w-0 items-center gap-2">
                              <KindIcon kind="project" size="sm" />
                              <span className="truncate">{p.name}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </WhereCard>
                ) : null}
              </div>
            }
          </section>
        )}

        <section className="grid gap-2" aria-labelledby={`${uid}-checks`}>
          <h3
            id={`${uid}-checks`}
            className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
          >
            Checks
          </h3>
          <ul className="grid gap-1.5">
            <Check icon={checks.blocking > 0 ? "block" : "ok"}>
              {checks.blocking > 0
                ? plural(checks.blocking, "blocking finding", "blocking findings")
                : "No blocking findings"}
            </Check>
            {checks.warnings.length > 0 ? (
              <Check icon="warn">
                <span className="inline-flex flex-wrap items-center gap-x-2">
                  {plural(checks.warnings.length, "warning", "warnings")}
                  <Button
                    type="button"
                    variant="link"
                    data-testid="skill-publish-warnings-toggle"
                    aria-expanded={showWarnings}
                    aria-controls={warningsId}
                    className="relative h-auto p-0 text-[13px] text-primary-text after:absolute after:-inset-3 lg:after:hidden"
                    onClick={() => setShowWarnings((v) => !v)}
                  >
                    {showWarnings ? "Hide" : "Show"}
                  </Button>
                </span>
                <ul
                  id={warningsId}
                  data-testid="skill-findings"
                  aria-label="Scan findings"
                  hidden={!showWarnings}
                  className="mt-1 grid gap-0.5 text-muted-foreground text-xs"
                >
                  {checks.warnings.map((f) => (
                    <li key={`${f.code}:${f.path}:${f.line ?? 0}`} className="break-words">
                      {warningLine(f)}
                    </li>
                  ))}
                </ul>
              </Check>
            ) : null}
            <Check icon={checks.outside ? "block" : "ok"}>
              {checks.outside ? "Outside content: mark it reviewed first." : "No outside content"}
            </Check>
            {checks.nameClash ? (
              <Check icon="block">
                {`${checks.nameClash.target} already has a skill named “${checks.nameClash.name}”. Rename yours first.`}
              </Check>
            ) : null}
          </ul>
        </section>

        <div className="grid gap-1 text-[13px]">
          <p>{reviewerLine(reviewers)}</p>
          {promote ? null : (
            <p className="text-muted-foreground">{publishSentence(version, where, unitName)}</p>
          )}
        </div>

        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}

        <div className="grid gap-2">
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={TOUCH}
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="skill-publish-send"
              className={TOUCH}
              disabled={blocked || pending}
              aria-describedby={blocked ? reasonId : undefined}
              onClick={() => {
                if (blocked || pending) return;
                onSend(promote ? undefined : (target ?? undefined));
              }}
            >
              {pending ? <Spinner /> : <Send aria-hidden />}
              {label}
            </Button>
          </DialogFooter>
          {blocked ? (
            <p id={reasonId} className="text-muted-foreground text-xs sm:text-right">
              {reasons[0]}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
