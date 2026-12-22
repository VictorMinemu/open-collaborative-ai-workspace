"use client";
import {
  AutomationTimeZone,
  type GrowthSettingsUpdate,
  isGrowthPool,
  type MemoryGrowthSettings,
  type MemoryScope,
  modelRefKey,
} from "@ocw/contracts";
import { ChevronDown, NotebookPen } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { TimeZoneField } from "@/components/automations/schedule-builder";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isApiError } from "@/lib/api";
import { type GrowthKey, type GrowthUpdate, growthKey, useGrowthSettings } from "@/lib/memory-growth-queries";
import { useMe } from "@/lib/queries";
import { GrowthHistoryView } from "./growth-history";
import { GrowthStatus, growthModelName, growthReasonText, growthStateText } from "./growth-status";

type Problem = "changed" | "offline" | "denied" | null;
type Purpose = "memory" | "style" | "patterns" | "skills" | "completions";
const tap = "max-lg:min-h-11";
const select =
  "h-9 w-full min-w-0 max-w-full truncate rounded-md border bg-background px-2 text-foreground text-sm focus-visible:outline-2 focus-visible:outline-ring max-lg:h-11";
export function initialReview(s: MemoryGrowthSettings): GrowthSettingsUpdate {
  return {
    enabled: true,
    memory: s.memory,
    style: s.style,
    patterns: s.patterns,
    skills: s.skills,
    completions: s.completions,
    sharedScopeId: s.sharedScopeId,
    model: s.model,
    expectedVersion: s.revision,
    allowMetered: false,
    policyId: s.policyId,
    timeZone: s.enrolledAt ? s.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  };
}
export function callCeiling(s: Pick<GrowthSettingsUpdate, Purpose | "sharedScopeId">, limit: number) {
  return Math.min(
    limit,
    Number(s.memory || s.patterns || s.skills) +
      Number(s.style) +
      Number(!!s.sharedScopeId) +
      Number(s.skills && s.completions) +
      (s.skills ? 2 : 0),
  );
}

interface FormProps {
  settings: MemoryGrowthSettings;
  busy: boolean;
  problem: Problem;
  onChange: (input: GrowthUpdate) => void;
  onRefresh: () => void;
}
function fieldReason(
  unavailable: boolean,
  model: boolean,
  teamMissing: boolean,
  selected: boolean,
  needConsent: boolean,
) {
  if (unavailable) return "These settings aren’t available with your current access.";
  if (!model) return "Choose a model to enable reviews.";
  if (teamMissing) return "Choose a team for shared proposals.";
  if (!selected) return "Choose at least one activity.";
  if (needConsent) return "Confirm metered calls before saving.";
  return null;
}
export function ReviewForm({ settings: s, busy, problem, onChange, onRefresh }: FormProps) {
  const zoneId = useId();
  const [initial] = useState(() => initialReview(s));
  const [draft, set] = useState(initial);
  const [sharing, setSharing] = useState(!!draft.sharedScopeId);
  const [clearing, setClearing] = useState(false);
  const hasModel = !!draft.model && s.models.some((m) => modelRefKey(m) === modelRefKey(draft.model!));
  const validZone = AutomationTimeZone.safeParse(draft.timeZone).success;
  const active = callCeiling(draft, s.dailyLimit);
  const paid = hasModel && draft.model?.backend === "org_key";
  const pooled = hasModel && isGrowthPool(draft.model);
  const stale =
    problem === "changed" || draft.policyId !== s.policyId || draft.expectedVersion !== s.revision;
  const blocked = s.reason === "access_lost" || problem === "denied";
  const needed = fieldReason(
    blocked,
    hasModel,
    sharing && !draft.sharedScopeId,
    active > 0,
    paid && !draft.allowMetered,
  );
  const change = (patch: Partial<GrowthSettingsUpdate>) =>
    set((old) => ({ ...old, ...patch, allowMetered: false }));
  const toggle = (key: Purpose, title: string, hint?: string) => (
    <Toggle
      label={title}
      value={draft[key]}
      disabled={key === "completions" && !draft.skills}
      onChange={(v) => change({ [key]: v, ...(key === "skills" && !v ? { completions: false } : {}) })}
      hint={hint}
    />
  );
  return (
    <div className="space-y-4 px-4 py-4 text-sm sm:px-6">
      <div className="space-y-1">
        <h3 className="font-semibold text-base">{s.agentName}</h3>
        <p>
          Review words you type and send after enrollment. Personal memory can update automatically. You
          decide on writing style, skills and automations. Team changes require approval.
        </p>
        <GrowthStatus latest={s.latest} nextRun={s.nextRun} timeZone={s.timeZone} />
        {s.reason ? <p className="font-medium">{growthReasonText[s.reason]}</p> : null}
      </div>
      <fieldset disabled={busy || blocked || stale} className="grid min-w-0 divide-y rounded-lg border px-3">
        {toggle("memory", "Review personal memory", "Save supported changes and a weekly log.")}
        {toggle("style", "Suggest a writing style", "Use only your own writing in a separate call.")}
        <div>
          <Toggle
            label="Propose changes for a team"
            value={sharing}
            disabled={s.teams.length === 0}
            onChange={(v) => {
              setSharing(v);
              change({ sharedScopeId: null });
            }}
            hint={
              s.teams.length
                ? "Only eligible messages from that team’s channels."
                : "No eligible team is available."
            }
          />
          {sharing ? (
            <label className="grid min-w-0 gap-1 pb-3">
              Team
              <select
                className={select}
                value={draft.sharedScopeId ?? ""}
                onChange={(e) => change({ sharedScopeId: e.target.value || null })}
              >
                <option value="">Choose a team</option>
                {s.teams.map((t) => (
                  <option key={t.scopeId} value={t.scopeId}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        {toggle(
          "patterns",
          "Suggest skills and automations",
          "Require three distinct examples of the same task.",
        )}
        {toggle(
          "skills",
          "Evaluate skill improvements",
          "Compare both versions against saved examples in two calls.",
        )}
        {toggle(
          "completions",
          "Review Work Zone feedback on completion",
          draft.skills
            ? "Uses prompts you mark as feedback, independently of session summaries."
            : "Turn on skill improvements first. This is separate from session summaries.",
        )}
      </fieldset>
      <fieldset disabled={busy || blocked || stale} className="min-w-0 space-y-3">
        <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {s.models.length ? (
            <label className="grid min-w-0 gap-1 font-medium">
              Model
              <select
                className={select}
                value={hasModel ? modelRefKey(draft.model!) : ""}
                onChange={(e) =>
                  change({ model: s.models.find((m) => modelRefKey(m) === e.target.value) ?? null })
                }
              >
                <option value="">Choose a model</option>
                {s.models.map((m) => (
                  <option value={modelRefKey(m)} key={modelRefKey(m)}>
                    {growthModelName(m)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>No eligible model is set up.</p>
          )}
          <div className="min-w-0 max-lg:[&_input]:min-h-11">
            <TimeZoneField
              id={zoneId}
              testId="growth-review-zone"
              value={draft.timeZone}
              onChange={(timeZone) => change({ timeZone })}
            />
          </div>
        </div>
        <div className="space-y-1 rounded-md bg-muted/50 p-3 text-sm">
          <p>
            <strong>{s.payer}</strong> ·{" "}
            {paid
              ? "Metered organization key"
              : pooled
                ? "ChatGPT subscription (pool), not metered"
                : hasModel
                  ? "Local mock, no charge"
                  : "No model selected"}
          </p>
          {pooled ? (
            <p>
              Runs on {s.payer}’s ChatGPT subscription accounts. The pool picks a small model for each call.
            </p>
          ) : null}
          <p>
            Up to{" "}
            <strong>
              {active} {active === 1 ? "call" : "calls"}
            </strong>{" "}
            per UTC day with these settings. Your agents share a limit of {s.dailyLimit}.
          </p>
          {s.costLimitMicros !== null ? (
            <p>Organization key budget · USD {s.costLimitMicros / 1_000_000} per day</p>
          ) : null}
          {validZone && (
            <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
              First run at 2 AM in {draft.timeZone}, then every 24 hours. Changes begin a new review period.
            </p>
          )}
          {paid ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 font-medium">
              <input
                type="checkbox"
                disabled={!validZone}
                checked={!stale && draft.allowMetered}
                onChange={(e) => set({ ...draft, allowMetered: e.target.checked })}
                className="size-4 accent-primary"
              />
              Allow metered calls
            </label>
          ) : null}
        </div>
      </fieldset>
      {clearing ? (
        <div className="space-y-2 rounded-lg border p-3">
          <h4 className="font-medium">Clear review data?</h4>
          <p>
            This turns reviews off and removes suggestions, source links and review settings. Saved files,
            file history, saved examples and billing records remain.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              className={tap}
              variant="destructive"
              disabled={busy}
              onClick={() => onChange({ clear: true, expectedVersion: s.revision })}
            >
              Confirm clear
            </Button>
            <Button className={tap} variant="outline" disabled={busy} onClick={() => setClearing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      <div className="space-y-2">
        {stale ? (
          <div role="alert">
            Settings or billing terms changed. Review the latest details before saving.
            <Button className={tap} variant="link" onClick={onRefresh}>
              Load latest
            </Button>
          </div>
        ) : (
          <p role="status" className="text-muted-foreground text-sm">
            {problem === "offline" ? "Could not save. Your choices are still here." : needed}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className={tap}
            disabled={!validZone || !!needed || busy || stale || clearing}
            onClick={() => onChange(draft)}
          >
            {busy ? "Saving…" : s.enrolledAt && !s.enabled ? "Resume reviews" : "Save settings"}
          </Button>
          {s.enabled ? (
            <Button
              type="button"
              className={tap}
              variant="outline"
              disabled={busy || clearing}
              onClick={() => onChange({ ...initialReview(s), enabled: false })}
            >
              Pause reviews
            </Button>
          ) : null}
          {s.revision && !clearing ? (
            <Button
              type="button"
              className={tap}
              variant="ghost"
              disabled={busy}
              onClick={() => setClearing(true)}
            >
              Clear review data
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Toggle({
  label,
  value,
  onChange,
  disabled = false,
  hint,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  hint?: string | undefined;
}) {
  const id = useId();
  return (
    <div className="flex min-h-14 items-center justify-between gap-4">
      <label className="flex min-h-11 flex-1 cursor-pointer flex-col justify-center py-2" htmlFor={id}>
        <span id={`${id}-title`} className="font-medium">
          {label}
        </span>
        {hint ? (
          <span id={`${id}-hint`} className="text-muted-foreground text-xs">
            {hint}
          </span>
        ) : null}
      </label>
      <Switch
        id={id}
        aria-labelledby={`${id}-title`}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="max-lg:after:absolute max-lg:after:-inset-x-1.5 max-lg:after:-inset-y-3.5 max-lg:after:content-['']"
        checked={value}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

function AuthorizedControls({ identity }: { identity: GrowthKey }) {
  const { query, save } = useGrowthSettings(identity);
  const mobile = useMediaQuery("(max-width: 1023px)");
  const [open, setOpen] = useState(false);
  const [reset, refresh] = useState(0);
  const controlsId = useId();
  const historyId = useId();
  const [historyOpen, setHistoryOpen] = useState(false);
  const s = query.data;
  if (!s || query.isError || s.agentId !== identity[4] || isApiError(save.error, 404)) return null;
  const label = s.enabled ? "On" : growthStateText[s.state];
  const toggle = (
    <>
      <NotebookPen className="size-4 text-muted-foreground" aria-hidden />
      <span>Memory review</span>
      <span className="ml-auto text-muted-foreground text-xs">{label}</span>
      <ChevronDown className={open ? "size-4 rotate-180" : "size-4"} aria-hidden />
    </>
  );
  const error = save.isError
    ? isApiError(save.error, 409)
      ? "changed"
      : isApiError(save.error, 403)
        ? "denied"
        : "offline"
    : null;
  const body = (
    <>
      <div className="border-b px-4 py-2 sm:px-6">
        <h3>
          <Button
            aria-expanded={historyOpen}
            aria-controls={historyId}
            variant="ghost"
            className="w-full justify-between px-0 max-lg:h-11"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            Review history{" "}
            <ChevronDown aria-hidden className={historyOpen ? "size-4 rotate-180" : "size-4"} />
          </Button>
        </h3>
        <div id={historyId} hidden={!historyOpen} className="pb-2">
          {historyOpen && (
            <GrowthHistoryView
              key={s.revision}
              identity={identity}
              zone={s.timeZone}
              onNavigate={() => setOpen(false)}
            />
          )}
        </div>
      </div>
      <ReviewForm
        key={`${s.revision}:${reset}`}
        settings={s}
        busy={save.isPending}
        problem={error}
        onRefresh={() => {
          save.reset();
          void query.refetch().then(() => refresh((n) => n + 1));
        }}
        onChange={(input) => save.mutate(input, { onSuccess: () => toast.success("Review settings saved.") })}
      />
    </>
  );
  const row =
    "flex min-h-11 w-full items-center gap-2 px-4 text-sm font-medium hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-6";
  return (
    <div className="shrink-0 border-b">
      {mobile ? (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger className={row} aria-label="Memory review">
            {toggle}
          </SheetTrigger>
          <SheetContent side="right" className="w-full max-w-full gap-0">
            <SheetTitle className="border-b px-4 py-4">Memory review</SheetTitle>
            <SheetDescription className="sr-only">
              Choose what this agent can review and confirm any model charges.
            </SheetDescription>
            <div
              data-testid="growth-review-options"
              className="scrollbar-thin min-h-0 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]"
            >
              {body}
            </div>
          </SheetContent>
        </Sheet>
      ) : (
        <>
          <h2>
            <button
              type="button"
              aria-label="Memory review"
              aria-expanded={open}
              aria-controls={controlsId}
              onClick={() => setOpen((v) => !v)}
              className={row}
            >
              {toggle}
            </button>
          </h2>
          <div
            id={controlsId}
            data-testid="growth-review-options"
            hidden={!open}
            className="scrollbar-thin max-h-[min(75dvh,48rem)] overflow-y-auto overscroll-contain"
          >
            {open ? body : null}
          </div>
        </>
      )}
    </div>
  );
}
export function GrowthControls({ scope }: { scope: MemoryScope }) {
  const me = useMe({ enabled: false }).data;
  if (!me || scope.kind !== "personal" || !scope.agentId || !scope.viewerCan.includes("read")) return null;
  const identity = growthKey(me.organization.id, me.user.id, scope.id, scope.agentId);
  return <AuthorizedControls key={identity.join("/")} identity={identity} />;
}
