"use client";

import {
  PERMISSION_MODE_HINTS,
  type UpdateWorkZoneUserPreferencesRequest,
  type WorkZoneUserPreferences,
} from "@ocw/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { PERMISSION_MODES, permissionModeMeta } from "@/components/work-zone/meta";
import { onRadioGroupKeyDown, RowCheck, radioRowClass } from "@/components/work-zone/new-session-sections";
import { errorMessage, isApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  settingsPreferencesRetry,
  useSaveWorkZonePreferences,
  useWorkZonePreferences,
} from "@/lib/workzone-queries";
import { preferenceSaves } from "./preference-saves";

/**
 * Settings › Work Zone (07.13.1.1.3 D-05, ADR-0050): the member's own start preference. It only chooses what the New
 * session dialog opens on; the API still decides every start mode (ADR-0012: org policy ∩ device opt-in ∩ grain), so
 * any mode can be saved here and a device that does not offer it lowers it with a note.
 */
export function WorkZonePreferencesCard() {
  const prefs = useWorkZonePreferences(true, { retry: settingsPreferencesRetry });
  const save = useSaveWorkZonePreferences();
  return (
    <section className="grid gap-3" aria-labelledby="wz-prefs-heading" data-testid="wz-prefs-card">
      <div>
        <h2 id="wz-prefs-heading" className="font-semibold text-[15px] tracking-tight">
          New sessions
        </h2>
        <p className="mt-0.5 text-muted-foreground text-sm">
          The permission mode the New session dialog starts in. You can still change it for any session.
        </p>
      </div>
      {prefs.isPending ? (
        <Skeleton className="h-[26rem] rounded-2xl" />
      ) : prefs.isError ? (
        <PreferencesLoadError
          error={prefs.error}
          onRetry={() => void prefs.refetch()}
          retrying={prefs.isFetching}
        />
      ) : (
        <WorkZonePreferencesForm saved={prefs.data} onChange={(patch) => save.mutateAsync(patch)} />
      )}
    </section>
  );
}

/**
 * The card when the preference could not be read (review IN-04): a role without `work_session.create` (the module may
 * still be on) is told so in words; any other failure names what failed and offers Try again.
 */
export function PreferencesLoadError({
  error,
  onRetry,
  retrying,
}: {
  error: unknown;
  onRetry: () => void;
  retrying: boolean;
}) {
  if (isApiError(error, 403)) {
    return (
      <p
        data-testid="wz-prefs-forbidden"
        className="rounded-2xl border border-dashed px-4 py-6 text-center text-muted-foreground text-sm"
      >
        Your role can't start Work Zone sessions, so there's no start mode to set here.
      </p>
    );
  }
  return (
    <div className="rounded-2xl border bg-card">
      <ServerUnreachable
        title="Couldn't load your Work Zone preferences"
        onRetry={onRetry}
        retrying={retrying}
      />
    </div>
  );
}

/** "Last used: {Mode}", or "Not used yet" before the person chose any mode (D-05). */
export function lastUsedLine(prefs: WorkZoneUserPreferences): string {
  const last = prefs.lastPermissionMode;
  return last ? `Last used: ${permissionModeMeta(last)?.label ?? last}` : "Not used yet";
}

/** Full access in Settings: the mode's one hint (07.22 D-11) and what still decides it (D-05). */
const FULL_ACCESS_HINT = `${PERMISSION_MODE_HINTS.fullAccess} Your organization and each device must still allow it.`;

/**
 * The form: a local draft so a choice shows at once; each change saves only the changed key with the toast "Saved",
 * one save at a time in the order they were made (review WR-02), and a refused save goes back to the last saved row.
 * Arrow keys only move focus in the radio group; Space, Enter or a click chooses (and saves).
 */
export function WorkZonePreferencesForm({
  saved,
  onChange,
}: {
  saved: WorkZoneUserPreferences;
  onChange: (patch: UpdateWorkZoneUserPreferencesRequest) => Promise<WorkZoneUserPreferences>;
}) {
  const [draft, setDraft] = useState<WorkZoneUserPreferences>(saved);
  const lastUsedId = useId();
  const send = useRef(onChange);
  send.current = onChange;
  const [saves] = useState(() => preferenceSaves(saved, (patch) => send.current(patch)));

  // A save elsewhere (another tab, a start that recorded the last mode) arrives as new saved values.
  useEffect(() => {
    setDraft(saves.confirm(saved));
  }, [saves, saved]);

  async function change(patch: UpdateWorkZoneUserPreferencesRequest) {
    const done = saves.change(patch);
    setDraft(saves.shown());
    const result = await done;
    setDraft(result.shown);
    if (result.ok) toast.success("Saved");
    else toast.error("Couldn't save your Work Zone preferences", { description: errorMessage(result.error) });
  }

  return (
    <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
      <div className="grid gap-2 p-4 sm:p-5">
        <div className="font-medium text-sm" aria-hidden>
          Default permission mode
        </div>
        <div
          className="divide-y overflow-hidden rounded-lg border"
          role="radiogroup"
          aria-label="Default permission mode"
          onKeyDown={(e) => onRadioGroupKeyDown(e, { select: false })}
        >
          {PERMISSION_MODES.map((meta) => {
            const Icon = meta.icon;
            const selected = draft.defaultPermissionMode === meta.value;
            const warning = meta.tone === "warning";
            return (
              <button
                key={meta.value}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                data-testid={`wz-prefs-mode-${meta.value}`}
                onClick={() => {
                  if (!selected) void change({ defaultPermissionMode: meta.value });
                }}
                className={cn(radioRowClass, "min-h-11 items-start")}
              >
                <Icon
                  aria-hidden
                  className={cn(
                    "mt-0.5 size-4 shrink-0",
                    warning
                      ? "text-amber-600 dark:text-amber-400"
                      : selected
                        ? "text-primary"
                        : "text-foreground/80",
                  )}
                />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="font-medium text-[13px] leading-tight">{meta.label}</span>
                  <span
                    className={cn(
                      "text-xs leading-snug",
                      warning ? "text-amber-700 dark:text-amber-300/90" : "text-muted-foreground",
                    )}
                  >
                    {warning ? FULL_ACCESS_HINT : meta.hint}
                  </span>
                </span>
                <RowCheck checked={selected} />
              </button>
            );
          })}
        </div>
      </div>

      {/* biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label */}
      <label
        data-testid="wz-prefs-remember-row"
        className="flex min-h-11 cursor-pointer items-center justify-between gap-4 border-t p-4 sm:p-5"
      >
        <span className="grid min-w-0 gap-0.5">
          <span className="font-medium text-sm">Start in the last mode I used</span>
          <span
            id={lastUsedId}
            data-testid="wz-prefs-last-used"
            className="text-[12.5px] text-muted-foreground leading-snug"
          >
            {lastUsedLine(draft)}
          </span>
        </span>
        <Switch
          data-testid="wz-prefs-remember"
          checked={draft.rememberLastMode}
          onCheckedChange={(on) => void change({ rememberLastMode: on })}
          aria-label="Start in the last mode I used"
          aria-describedby={lastUsedId}
        />
      </label>
    </div>
  );
}
