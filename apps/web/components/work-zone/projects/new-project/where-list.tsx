"use client";

import { Laptop, Server } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { onRadioGroupKeyDown, RowCheck, radioRowClass, TOUCH } from "../../new-session-sections";
import type { WhereRow } from "./model";

/**
 * Where (UI-SPEC § 2.3, ADR-0106): one radio group, one tab stop, arrows move and choose. Shared servers first, then each
 * of the viewer's own devices by name (one that can't create now is disabled with why); the rows are the API's creation
 * targets (`device.use` decided there), never another member's desktop device.
 */
export function WhereList({
  rows,
  value,
  onChange,
  disabled = false,
}: {
  rows: readonly WhereRow[];
  value: string | null;
  onChange: (deviceId: string) => void;
  disabled?: boolean;
}) {
  const enabled = rows.filter((r) => !r.disabled);
  const stop = enabled.some((r) => r.deviceId === value) ? value : (enabled[0]?.deviceId ?? null);
  return (
    <div
      role="radiogroup"
      aria-label="Where"
      data-testid="new-project-where"
      onKeyDown={onRadioGroupKeyDown}
      className="divide-y overflow-hidden rounded-lg border bg-card"
    >
      {rows.map((r) => {
        const checked = r.deviceId === value;
        const Icon = r.hostKind === "service" ? Server : Laptop;
        return (
          <button
            key={r.deviceId}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={`${r.label}, ${r.caption}`}
            tabIndex={r.deviceId === stop ? 0 : -1}
            disabled={disabled || r.disabled}
            data-testid="where-row"
            data-device-id={r.deviceId}
            onClick={() => onChange(r.deviceId)}
            className={radioRowClass}
          >
            <Icon
              aria-hidden
              className={cn("size-4 shrink-0", checked ? "text-primary" : "text-muted-foreground")}
            />
            <span
              className={cn(
                "flex min-w-0 flex-1 items-baseline justify-between gap-x-3 max-sm:flex-col max-sm:items-start max-sm:gap-0.5",
                r.disabled && "opacity-60",
              )}
            >
              <span className="min-w-0 truncate font-medium text-sm leading-tight">{r.label}</span>
              <span className="min-w-0 truncate text-muted-foreground text-xs">{r.caption}</span>
            </span>
            <RowCheck checked={checked} />
          </button>
        );
      })}
    </div>
  );
}

/**
 * No device can create a project (UI-SPEC § 2.3 "Where: none"): admins get the way to Settings › Devices, others the
 * ask sentence. "Create without a folder" (U-4, the existing `POST /work-projects`) only where the chosen team says the
 * viewer manages it (`viewerCanManage`, resolver-decided); the API keeps `work_project.manage`.
 */
export function NoWhere({
  personal = false,
  canManageWorkZone,
  canCreateWithoutFolder,
  onCreateWithoutFolder,
  creating,
  disabled,
}: {
  /** ADR-0106: a personal project needs one of the viewer's own devices. */
  personal?: boolean;
  canManageWorkZone: boolean;
  canCreateWithoutFolder: boolean;
  onCreateWithoutFolder: () => void;
  creating: boolean;
  disabled: boolean;
}) {
  return (
    <div className="grid gap-3">
      <div className="grid gap-1 rounded-lg border border-dashed px-4 py-4 text-[13px] leading-snug">
        <p className="font-medium text-foreground">
          {personal
            ? "None of your computers is connected yet."
            : "No computer can create projects right now."}
        </p>
        {personal ? (
          <p className="text-muted-foreground">
            Open the desktop app on a computer and set up its projects folder. It shows up here.
          </p>
        ) : canManageWorkZone ? (
          <Link
            href="/settings/devices"
            className={cn(
              "w-fit text-primary underline underline-offset-4 outline-none hover:no-underline focus-visible:ring-[3px] focus-visible:ring-ring/40",
              "max-md:inline-flex max-md:min-h-11 max-md:items-center",
            )}
          >
            Turn it on in Settings › Devices
          </Link>
        ) : (
          <p className="text-muted-foreground">Ask an admin to turn on project creation on a server.</p>
        )}
      </div>
      {canCreateWithoutFolder ? (
        <Button
          type="button"
          variant="outline"
          data-testid="new-project-no-folder"
          onClick={onCreateWithoutFolder}
          disabled={disabled || creating}
          className={cn("w-fit", TOUCH, "max-md:h-11")}
        >
          {creating ? <Spinner /> : null}
          Create without a folder
        </Button>
      ) : null}
    </div>
  );
}
