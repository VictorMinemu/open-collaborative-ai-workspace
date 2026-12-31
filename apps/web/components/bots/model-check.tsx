"use client";

import type { ModelCheck, ModelCheckError, ProviderCatalogEntry } from "@ocw/contracts";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { useCheckModels, useSetAutoAddModels } from "@/lib/bots-queries";
import { formatDate, relativeTime } from "@/lib/utils";

/**
 * Settings › Models, what the daily check knows (ADR-0187): which models a provider has today, which are new, and which
 * are leaving. Turning one on or off stays the administrator's decision, saved with the rest of the list.
 */

export interface ModelRow {
  id: string;
  label: string;
  hint: string;
  allowed: boolean;
  /** Turned on by the daily check, not looked at yet. */
  isNew: boolean;
  /** Why an allowed model may stop answering. */
  warning: string | null;
  /** Added by hand and not in the provider's list: only its id is known. */
  custom: boolean;
}

/** `shown` first, and `more` behind one tap: what the provider has and nobody turned on. */
export function modelRows(
  entry: Pick<ProviderCatalogEntry, "models">,
  allowedModels: readonly string[],
  check: Pick<ModelCheck, "models"> | null,
): { shown: ModelRow[]; more: ModelRow[] } {
  const allowed = new Set(allowedModels);
  const catalogue = new Map(entry.models.map((m) => [m.id, m]));
  const listed = new Map((check?.models ?? []).map((m) => [m.id, m]));

  const row = (id: string): ModelRow => {
    const known = catalogue.get(id);
    const live = listed.get(id);
    const noImages = live && !live.images ? "Doesn't read images" : null;
    return {
      id,
      label: live?.label ?? known?.label ?? id,
      hint: known?.hint ?? noImages ?? (live ? id : "Custom model"),
      allowed: allowed.has(id),
      isNew: !!live?.isNew && allowed.has(id),
      warning: warningOf(live),
      custom: !known && !live,
    };
  };

  const usable = (id: string) => {
    const live = listed.get(id);
    return live ? !live.missing && live.status !== "retired" : listed.size === 0;
  };
  const shownIds = [
    ...allowedModels.filter((id) => listed.get(id)?.isNew),
    ...entry.models.map((m) => m.id).filter((id) => allowed.has(id) || usable(id)),
    ...allowedModels,
  ];
  const shown = [...new Set(shownIds)];
  const more = [...listed.values()]
    .filter((m) => usable(m.id) && !shown.includes(m.id))
    .sort((a, b) => (b.releasedAt ?? "").localeCompare(a.releasedAt ?? "") || a.label.localeCompare(b.label));
  return { shown: shown.map(row), more: more.map((m) => row(m.id)) };
}

function warningOf(live: ModelCheck["models"][number] | undefined): string | null {
  if (!live) return null;
  if (live.status === "retired") return "Retired by its provider";
  if (live.missing) return "No longer in the provider's list";
  if (live.retiresAt) return `Leaves on ${formatDate(live.retiresAt)}`;
  return live.status === "deprecated" ? "Being retired by its provider" : null;
}

const ERRORS: Record<ModelCheckError, string> = {
  unreachable: "the provider didn't answer",
  refused: "the provider refused the key",
  bad_answer: "the answer made no sense",
  no_credential: "there is no sign-in to ask with",
  runtime_silent: "your bot runtime didn't answer",
};

/** One sentence: when it was checked, or why it could not be, and that nothing was lost. */
export function checkSummary(check: ModelCheck, now = Date.now()): string {
  if (check.error) {
    const why = `Couldn't check for new models: ${ERRORS[check.error]}.`;
    return check.lastOkAt ? `${why} This is the list of ${relativeTime(check.lastOkAt, now)}.` : why;
  }
  if (check.lastTryAt && (!check.lastOkAt || check.lastTryAt > check.lastOkAt))
    return "Checking for new models…";
  if (!check.lastOkAt) return "New models are checked every day.";
  return `Checked every day. Last time ${relativeTime(check.lastOkAt, now)}.`;
}

export function ModelCheckBar({
  entry,
  check,
}: {
  entry: Pick<ProviderCatalogEntry, "provider" | "label" | "authMode">;
  check: ModelCheck;
}) {
  const run = useCheckModels();
  const auto = useSetAutoAddModels();
  const plan = entry.authMode === "subscription";

  async function checkNow() {
    const before = new Set(check.models.filter((m) => m.isNew).map((m) => m.id));
    try {
      const after = await run.mutateAsync(check.provider);
      if (after.error) {
        toast.error("Couldn't check for new models", {
          description: `${ERRORS[after.error].replace(/^./u, (c) => c.toUpperCase())}. Your list stays as it was.`,
        });
        return;
      }
      // A plan's list is read by the bots' runtime: its answer arrives a moment later, by itself.
      if (plan) {
        toast.success("Asking your bot runtime");
        return;
      }
      const added = after.models.filter((m) => m.isNew && !before.has(m.id));
      toast.success(
        added.length === 0 ? "No new models" : `New: ${added.map((m) => m.label).join(", ")}`,
        added.length === 0
          ? undefined
          : { description: "People can choose it now. No bot changed its model." },
      );
    } catch (err) {
      toast.error("Couldn't check for new models", { description: errorMessage(err) });
    }
  }

  async function setAuto(autoAdd: boolean) {
    try {
      await auto.mutateAsync({ provider: check.provider, autoAdd });
    } catch (err) {
      toast.error("Couldn't save the change", { description: errorMessage(err) });
    }
  }

  const id = `auto-add-${check.provider}`;
  return (
    <div className="grid gap-2 rounded-lg border bg-background px-3 py-2.5" data-testid="model-check">
      <div className="flex items-start justify-between gap-3">
        <label htmlFor={id} className="min-w-0">
          <span className="block font-medium text-[13px]">Add new models automatically</span>
          <span className="block text-muted-foreground text-xs">
            {plan
              ? "People can choose them within a day of their release. No bot changes its model."
              : "People can choose them within a day of their release, billed to your organization. No bot changes its model."}
          </span>
        </label>
        <Switch
          id={id}
          checked={check.autoAdd}
          disabled={auto.isPending}
          onCheckedChange={(v) => void setAuto(v)}
          aria-label={`Add new ${entry.label} models automatically`}
          data-testid={id}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t pt-2">
        <p
          data-testid="model-check-status"
          className="flex min-w-0 flex-1 items-start gap-1.5 text-muted-foreground text-xs"
        >
          {check.error ? <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" /> : null}
          <span>{checkSummary(check)}</span>
        </p>
        <Button
          variant="ghost"
          size="sm"
          disabled={run.isPending}
          onClick={() => void checkNow()}
          data-testid={`check-models-${check.provider}`}
        >
          {run.isPending ? <Spinner /> : <RefreshCw />} Check now
        </Button>
      </div>
    </div>
  );
}
