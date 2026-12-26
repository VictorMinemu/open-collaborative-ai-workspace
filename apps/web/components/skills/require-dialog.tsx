"use client";

import type { SkillRuleTarget, UnitKind } from "@ocw/contracts";
import { TriangleAlert } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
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
import { OFFLINE_SENTENCE, refusalText } from "@/lib/skills-model";
import { cn } from "@/lib/utils";
import { TOUCH, WARNING_TONES } from "./save-version-dialog";

/**
 * 07.27 (D-19; UI-SPEC § 5.1; S3, S4, U-12): Require a skill for the company or a unit the viewer leads. Choosing a
 * target only asks the container for the live count (`onTarget`); the impact sentence says how many people it installs
 * for and that they can't remove it, and **Require it** always confirms (U-12): nothing is sent before it. The targets
 * come from the server's access answer (never computed here); a unit outside the skill's audience is listed disabled
 * with its reason. A flagged version can't be required (U-28). Edit keeps the unit and changes the version.
 */

export interface RequireUnitTarget {
  id: string;
  name: string;
  kind: UnitKind;
  /** Why it can't be chosen: not everyone in it can read the skill. */
  disabledReason?: "unreadable";
}

export type RequireImpact =
  | { state: "loading" }
  | {
      state: "ready";
      /** People the rule installs it for. */
      count: number;
      /** The unit's name; null for the company. */
      unitName?: string | null;
    };

export interface RequireDialogProps {
  open: boolean;
  title: string;
  mode: "create" | "edit";
  /** Where the viewer may require it (`enforceTargets`). */
  targets: { company: boolean; units: readonly RequireUnitTarget[] };
  stableVersion: { seq: number; version: string };
  /** Edit: the rule as it is (its version: "stable" or the kept version's seq, with that version's name). */
  initial?: { target: SkillRuleTarget; version: "stable" | number; keptVersion?: string };
  impact: RequireImpact;
  flagged: boolean;
  pending?: boolean;
  /** The server's refusal: `skill_mandatory_cap` (with the unit), `skill_outside_content`, "not_allowed", "offline". */
  refusal?: { code: string; unitName?: string | null } | null;
  /**
   * 07.45 D-19: Require a whole built-in pack. Only the title, the impact sentence and the confirm words change; the
   * targets and refusals are the same. No version: every rule follows stable.
   */
  pack?: { skillCount: number };
  onTarget: (target: SkillRuleTarget) => void;
  onConfirm: (rule: { target: SkillRuleTarget; version: "stable" | number }) => void;
  onOpenChange: (open: boolean) => void;
}

const FLAGGED = "Mark this version as reviewed before requiring it.";
const NOT_ALLOWED = "You can require skills only for teams you lead.";
/** Discretion: the § 5.1 errors have no sentence of their own. */
const FAILED = "Couldn't require the skill. Try again.";

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** The live S3 sentence (§ 5.1). */
export function requireImpactSentence(impact: Extract<RequireImpact, { state: "ready" }>): string {
  return impact.unitName
    ? `It's installed for ${people(impact.count)} in ${impact.unitName}. They can't remove it.`
    : `It's installed for everyone in the company (${people(impact.count)}). They can't remove it.`;
}

/** The pack mode's sentence: every skill of the pack, for everyone in the target. */
export function packRequireSentence(skillCount: number, unitName: string | null): string {
  const its = skillCount === 1 ? "Its 1 skill is" : `Its ${skillCount} skills are`;
  return `${its} installed for everyone in ${unitName ?? "the company"}. They can't remove ${skillCount === 1 ? "it" : "them"}.`;
}

function refusalSentence(refusal: NonNullable<RequireDialogProps["refusal"]>): string {
  switch (refusal.code) {
    case "skill_mandatory_cap":
      return refusalText(refusal.code, { unit: refusal.unitName ?? null });
    case "skill_outside_content":
      return FLAGGED;
    case "not_allowed":
    case "forbidden":
      return NOT_ALLOWED;
    case "offline":
      return OFFLINE_SENTENCE;
    default:
      return FAILED;
  }
}

/** The first target the dialog offers: the rule's own, else the company, else the first unit that can be chosen. */
function firstTarget(targets: RequireDialogProps["targets"], initial?: RequireDialogProps["initial"]) {
  if (initial) return initial.target;
  if (targets.company) return { kind: "org" } as const;
  const unit = targets.units.find((u) => !u.disabledReason);
  return unit ? ({ kind: "unit", unitId: unit.id } as const) : null;
}

function RadioCard({
  name,
  checked,
  disabled,
  label,
  onChoose,
  inputRef,
  children,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChoose: () => void;
  inputRef?: Ref<HTMLInputElement> | undefined;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid gap-2 rounded-lg border px-3 py-2.5 transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40",
        checked ? "border-primary/50 bg-primary/5" : "hover:bg-accent/40",
        disabled && "opacity-60",
      )}
    >
      <label className="flex min-h-7 cursor-pointer items-center gap-2 text-sm max-lg:min-h-11">
        <input
          ref={inputRef}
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

export function RequireDialog({
  open,
  title,
  mode,
  targets,
  stableVersion,
  initial,
  impact,
  flagged,
  pending = false,
  refusal,
  pack,
  onTarget,
  onConfirm,
  onOpenChange,
}: RequireDialogProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const firstRadio = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState<SkillRuleTarget | null>(() => firstTarget(targets, initial));
  const [lastUnit, setLastUnit] = useState<string | null>(() => {
    if (initial?.target.kind === "unit") return initial.target.unitId;
    return targets.units.find((u) => !u.disabledReason)?.id ?? null;
  });
  const [version, setVersion] = useState<"stable" | number>(initial?.version ?? "stable");

  // The count for the first target (later choices ask for it when they are made).
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once per open; choices call onTarget themselves.
  useEffect(() => {
    if (open && target) onTarget(target);
  }, [open]);

  if (!open) return null;
  const edit = mode === "edit";
  const choose = (next: SkillRuleTarget) => {
    setTarget(next);
    onTarget(next);
  };
  const ready = !!pack || impact.state === "ready";
  const blocked = flagged || !target || !ready || pending;
  const reasonId = `skill-require-reason-${uid}`;
  const unitTarget = target?.kind === "unit" ? target.unitId : null;
  const fixedUnit =
    edit && target?.kind === "unit" ? targets.units.find((u) => u.id === target.unitId) : null;
  const items = targets.units.map((u) => ({ value: u.id, label: u.name }));
  // Edit of a rule that keeps an older version offers that version; else the stable one.
  const kept =
    typeof initial?.version === "number" && initial.keptVersion
      ? { seq: initial.version, version: initial.keptVersion }
      : stableVersion;

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && onOpenChange(false)}>
      <DialogContent data-testid="skill-require-dialog" initialFocus={firstRadio} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">
            {edit ? "Change who it's required for" : pack ? `Require “${title}” for…` : `Require “${title}”`}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Required skills are on for everyone in scope, and they can't remove them.
          </DialogDescription>
        </DialogHeader>

        <section className="grid gap-2" aria-labelledby={`${uid}-for`}>
          <h3
            id={`${uid}-for`}
            className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
          >
            For
          </h3>
          {edit ? (
            <p className="flex items-center gap-2 text-sm">
              {fixedUnit ? <KindIcon kind={fixedUnit.kind} size="sm" /> : null}
              <span className="min-w-0 truncate">
                {target?.kind === "org" ? "The whole company" : (fixedUnit?.name ?? "")}
              </span>
            </p>
          ) : (
            <div role="radiogroup" aria-label="Who it's required for" className="grid gap-2">
              {targets.company ? (
                <RadioCard
                  name={`${uid}-target`}
                  checked={target?.kind === "org"}
                  disabled={pending}
                  label="The whole company"
                  inputRef={firstRadio}
                  onChoose={() => choose({ kind: "org" })}
                />
              ) : null}
              {targets.units.length > 0 ? (
                <RadioCard
                  name={`${uid}-target`}
                  checked={target?.kind === "unit"}
                  disabled={pending || lastUnit === null}
                  label="A team you lead"
                  inputRef={targets.company ? undefined : firstRadio}
                  onChoose={() => (lastUnit ? choose({ kind: "unit", unitId: lastUnit }) : undefined)}
                >
                  <Select
                    items={items}
                    value={unitTarget ?? lastUnit}
                    disabled={pending}
                    onValueChange={(v) => {
                      const unit = targets.units.find((u) => u.id === v);
                      if (!unit || unit.disabledReason) return;
                      setLastUnit(unit.id);
                      choose({ kind: "unit", unitId: unit.id });
                    }}
                  >
                    <SelectTrigger
                      data-testid="skill-require-unit"
                      aria-label="Team"
                      className="max-lg:h-11"
                    />
                    <SelectContent className="max-h-72 overflow-y-auto">
                      {targets.units.map((u) => (
                        <SelectItem
                          key={u.id}
                          value={u.id}
                          disabled={!!u.disabledReason}
                          className="max-md:min-h-11"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <KindIcon kind={u.kind} size="sm" />
                            <span className="grid min-w-0">
                              <span className="truncate">{u.name}</span>
                              {u.disabledReason ? (
                                <span className="text-muted-foreground text-xs">{`Not everyone in ${u.name} can read it.`}</span>
                              ) : null}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </RadioCard>
              ) : null}
            </div>
          )}
        </section>

        {pack ? null : (
          <section className="grid gap-2" aria-labelledby={`${uid}-version`}>
            <h3
              id={`${uid}-version`}
              className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
            >
              Version
            </h3>
            <div
              role="radiogroup"
              aria-labelledby={`${uid}-version`}
              className="flex flex-wrap gap-x-6 gap-y-2"
            >
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm max-lg:min-h-11">
                <input
                  ref={edit ? firstRadio : undefined}
                  type="radio"
                  name={`${uid}-version`}
                  checked={version === "stable"}
                  disabled={pending}
                  onChange={() => setVersion("stable")}
                  className="size-4 shrink-0 accent-primary"
                />
                Follow stable
              </label>
              <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm max-lg:min-h-11">
                <input
                  type="radio"
                  name={`${uid}-version`}
                  checked={version !== "stable"}
                  disabled={pending}
                  onChange={() => setVersion(kept.seq)}
                  className="size-4 shrink-0 accent-primary"
                />
                <span>
                  Keep <span className="font-mono">{kept.version}</span>
                </span>
              </label>
            </div>
          </section>
        )}

        <p role="status" aria-live="polite" className="min-h-5 font-medium text-[13px]">
          {pack ? (
            packRequireSentence(
              pack.skillCount,
              target?.kind === "unit"
                ? (targets.units.find((u) => u.id === target.unitId)?.name ?? null)
                : null,
            )
          ) : impact.state === "ready" ? (
            requireImpactSentence(impact)
          ) : (
            <span className="inline-flex items-center gap-2 font-normal text-muted-foreground">
              <Spinner className="size-3.5" />
              Counting people…
            </span>
          )}
        </p>

        {flagged ? (
          <p
            id={reasonId}
            role="note"
            className={cn("flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]", WARNING_TONES)}
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            {FLAGGED}
          </p>
        ) : null}
        {refusal ? (
          <p role="alert" className="text-[13px] text-destructive">
            {refusalSentence(refusal)}
          </p>
        ) : null}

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
            data-testid="skill-require-confirm"
            className={TOUCH}
            disabled={blocked}
            aria-describedby={flagged ? reasonId : undefined}
            onClick={() => {
              if (blocked || !target) return;
              onConfirm({ target, version: pack ? "stable" : version });
            }}
          >
            {pending ? <Spinner /> : null}
            {pack ? "Require pack" : "Require it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
