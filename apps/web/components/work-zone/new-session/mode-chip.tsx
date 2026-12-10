"use client";

import { PERMISSION_MODE_LABELS, type PermissionMode } from "@ocw/contracts";
import { Check } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { cn } from "@/lib/utils";
import { ControlChip, ControlSurface, SurfaceList, SurfaceOption } from "../control-surface";
import { PERMISSION_MODES } from "../meta";
import { CHIP_CLASS, CHIP_LABEL_CLASS, ChipTail, openOnArrowDown } from "./folder-chip";
import { type ModeOption, nextFocus } from "./model";

/**
 * Arrow keys, Home and End move focus between the rows and never choose (07.13.1.1.3 WR-02, T-07.22-16-01): Enter or
 * Space chooses through the row's button, so arrowing past Full access never selects it. Handled here (and stopped) so
 * the surface's own focus mover does not move a second time.
 */
function onModeKeyDown(e: KeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-surface-item]")];
  const next = nextFocus(items.indexOf(document.activeElement as HTMLElement), e.key, items.length);
  if (next === null) return;
  e.preventDefault();
  e.stopPropagation();
  items[next]?.focus();
}

/**
 * The Permissions surface (UI-SPEC § 1.4): the plain modes the device reports for the chosen agent, each with its hint;
 * a refused mode stays listed, disabled, with why. The lowered-preference note shows under the list. The options come
 * from `modeOptions` (the device's controls as the API filtered them): nothing here widens them.
 */
export function ModeSurfaceBody({
  options,
  value,
  onSelect,
  note,
}: {
  options: readonly ModeOption[];
  value: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
  /** The lowered-preference note (`resolveStartMode`), or null. */
  note: string | null;
}) {
  return (
    <div role="group" aria-label="Permissions" onKeyDown={onModeKeyDown} className="grid gap-0.5">
      <SurfaceList label="Permissions">
        {options.map((o) => {
          const meta = PERMISSION_MODES.find((m) => m.value === o.value);
          const Icon = meta?.icon;
          const selected = o.value === value;
          return (
            <SurfaceOption
              key={o.value}
              data-testid="mode-option"
              data-value={o.value}
              selected={selected}
              disabled={!o.available}
              onSelect={() => onSelect(o.value)}
              className="max-md:min-h-11"
              secondary={o.hint}
              reason={o.reason}
            >
              {Icon ? (
                <Icon
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0",
                    !o.available
                      ? "text-muted-foreground/60"
                      : meta?.tone === "warning"
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-muted-foreground",
                  )}
                />
              ) : null}
              <span className="min-w-0 truncate">{o.label}</span>
              {selected ? <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" /> : null}
            </SurfaceOption>
          );
        })}
      </SurfaceList>
      {note ? (
        <p
          data-testid="new-session-mode-note"
          className="px-2.5 pt-1 pb-1.5 text-[12px] text-muted-foreground leading-snug"
        >
          {note}
        </p>
      ) : null}
    </div>
  );
}

/** The Permission mode chip (UI-SPEC § 1.4): the mode's plain name and icon; Full access in the warning tone. */
export function ModeChip({
  options,
  value,
  onSelect,
  note,
  error,
}: {
  options: readonly ModeOption[];
  value: PermissionMode;
  onSelect: (mode: PermissionMode) => void;
  note: string | null;
  error?: string | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const meta = PERMISSION_MODES.find((m) => m.value === value);
  const Icon = meta?.icon;
  const warning = meta?.tone === "warning";
  return (
    <ControlSurface
      title="Permissions"
      testId="surface-mode"
      side="bottom"
      open={open}
      onOpenChange={setOpen}
      className="w-[22rem] max-w-[calc(100vw-1.5rem)]"
      trigger={
        <ControlChip
          data-testid="chip-mode"
          data-tone={warning ? "warning" : undefined}
          aria-haspopup="dialog"
          tone={warning ? "warning" : undefined}
          className={CHIP_CLASS}
          onKeyDown={openOnArrowDown(open, setOpen, "surface-mode")}
        >
          {Icon ? <Icon aria-hidden className="size-3.5 shrink-0" /> : null}
          <span className={CHIP_LABEL_CLASS}>
            <span className="sr-only">Permission mode: </span>
            {PERMISSION_MODE_LABELS[value]}
          </span>
          <ChipTail error={error} />
        </ControlChip>
      }
    >
      <ModeSurfaceBody
        options={options}
        value={value}
        onSelect={(mode) => {
          onSelect(mode);
          setOpen(false);
        }}
        note={note}
      />
    </ControlSurface>
  );
}
