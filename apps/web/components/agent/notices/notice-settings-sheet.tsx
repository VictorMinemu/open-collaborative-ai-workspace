"use client";

import {
  ClockTime,
  isKnownTimeZone,
  NOTICE_KINDS,
  type NoticeKind,
  type NoticePreferences,
} from "@ocw/contracts";
import { RotateCcw } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  useNoticePreferences,
  useNoticeZone,
  useUnmuteNoticeKind,
  useUpdateNoticePreferences,
} from "@/lib/notice-queries";
import { zoneCity } from "../time";

const TOUCH = "max-lg:h-11";

/**
 * The muted kinds as the sheet lists them (07.26 R20): one row per label, in the order its first kind was muted, with
 * every muted kind of that label (Connector decisions covers approved, rejected and expired).
 */
export function mutedRowsOf(kinds: readonly NoticeKind[]): Array<{ label: string; kinds: NoticeKind[] }> {
  const rows: Array<{ label: string; kinds: NoticeKind[] }> = [];
  for (const kind of kinds) {
    const label = NOTICE_KINDS[kind].label;
    const row = rows.find((r) => r.label === label);
    if (row) row.kinds.push(kind);
    else rows.push({ label, kinds: [kind] });
  }
  return rows;
}

/**
 * Notice settings (07.24 D-08, D-18; UI-SPEC § 6.6): the daily summary (on or off, and its time in the person's zone,
 * with a link to change the zone in Profile) and the kinds the person muted, each with Unmute. Every change saves at
 * once (no Save button) with its own toast, and a failed one rolls back with its sentence. A right sheet from 640, the
 * whole screen below. The settings are read when it opens (its content mounts with it), never before.
 */
export function NoticeSettingsSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full max-w-full sm:w-[28rem] sm:max-w-[92vw]"
        data-testid="notice-settings-sheet"
      >
        <div className="flex min-h-14 shrink-0 items-center border-b px-5 pr-14">
          <SheetTitle>Notice settings</SheetTitle>
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <NoticeSettingsBody />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function NoticeSettingsBody() {
  const prefs = useNoticePreferences();
  if (prefs.data) return <NoticeSettingsForm prefs={prefs.data} />;
  if (prefs.isError) {
    return (
      <div
        data-testid="notice-settings-error"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3"
      >
        <span className="text-[13px] text-muted-foreground">Couldn't load your notice settings.</span>
        <Button size="sm" variant="outline" className={TOUCH} onClick={() => void prefs.refetch()}>
          <RotateCcw />
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div data-testid="notice-settings-loading" aria-busy className="grid gap-4">
      <Skeleton className="h-5 w-32" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-9 w-2/3" />
      <Skeleton className="mt-4 h-5 w-24" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  );
}

function NoticeSettingsForm({ prefs }: { prefs: NoticePreferences }) {
  const update = useUpdateNoticePreferences();
  const unmute = useUnmuteNoticeKind();
  const personZone = useNoticeZone().timeZone;
  const zone = prefs.timeZone && isKnownTimeZone(prefs.timeZone) ? prefs.timeZone : personZone;

  const base = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const ids = {
    switchLabel: `${base}-switch-label`,
    switchHint: `${base}-switch-hint`,
    time: `${base}-time`,
    zone: `${base}-zone`,
    muted: `${base}-muted`,
  };

  // The time as typed; saved when the field is left or Enter is pressed, and reset to the saved one otherwise.
  const [draft, setDraft] = useState(prefs.digestTime);
  useEffect(() => setDraft(prefs.digestTime), [prefs.digestTime]);
  const commitTime = (value: string) => {
    if (!ClockTime.safeParse(value).success) {
      setDraft(prefs.digestTime);
      return;
    }
    if (value !== prefs.digestTime) update.mutate({ digestTime: value });
  };

  // Unmute removes its row (and its button): focus moves to the next row's Unmute, else the previous, else the heading.
  const list = useRef<HTMLUListElement>(null);
  const mutedHeading = useRef<HTMLHeadingElement>(null);
  const unmuteRow = (kinds: readonly NoticeKind[]) => {
    const buttons = Array.from(
      list.current?.querySelectorAll<HTMLElement>("[data-testid='notice-unmute']") ?? [],
    );
    const at = buttons.findIndex((b) => b.dataset.kind === kinds[0]);
    const next = buttons[at + 1] ?? buttons[at - 1] ?? mutedHeading.current;
    next?.focus();
    unmute.mutate(kinds);
  };

  return (
    <div className="grid gap-6">
      <section aria-labelledby={`${base}-digest`} className="grid gap-3">
        <h3 id={`${base}-digest`} className="font-semibold text-[15px] tracking-tight">
          Daily summary
        </h3>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label */}
        <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
          <Switch
            checked={prefs.digestEnabled}
            onCheckedChange={(on) => update.mutate({ digestEnabled: on })}
            aria-labelledby={ids.switchLabel}
            aria-describedby={ids.switchHint}
            data-testid="notice-digest-switch"
            className="mt-0.5"
          />
          <span className="grid gap-0.5">
            <span id={ids.switchLabel} className="font-medium text-sm">
              Send one summary a day
            </span>
            <span id={ids.switchHint} className="text-[12px] text-muted-foreground">
              Notes, automation and task notices wait for one summary. Reminders and security notices still
              arrive at once.
            </span>
          </span>
        </label>
        <div className="grid gap-2">
          <div className="flex items-center gap-3">
            <Label htmlFor={ids.time} className="shrink-0">
              At
            </Label>
            <Input
              id={ids.time}
              type="time"
              value={draft}
              disabled={!prefs.digestEnabled}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onBlur={(e) => commitTime(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTime(e.currentTarget.value);
                }
              }}
              aria-describedby={ids.zone}
              data-testid="notice-digest-time"
              className={`w-32 tabular-nums ${TOUCH}`}
            />
          </div>
          <p id={ids.zone} className="text-[12px] text-muted-foreground">
            In {zoneCity(zone)} ({zone}).{" "}
            <Link
              href="/settings/profile#time-zone"
              className="inline-flex items-center rounded-sm text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11"
            >
              Change it in Profile
            </Link>
            .
          </p>
        </div>
      </section>

      <section aria-labelledby={ids.muted} className="grid gap-2 border-t pt-6">
        <h3
          id={ids.muted}
          ref={mutedHeading}
          tabIndex={-1}
          className="font-semibold text-[15px] tracking-tight outline-none"
        >
          Muted
        </h3>
        {prefs.mutedKinds.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            Nothing muted. Use Mute on any notice to stop that kind.
          </p>
        ) : (
          <ul ref={list} aria-labelledby={ids.muted} className="grid divide-y">
            {mutedRowsOf(prefs.mutedKinds).map(({ label, kinds }) => {
              // The row's first kind names it (its focus rule and test ids); Unmute clears every kind of the label.
              const kind = kinds[0];
              return (
                <li
                  key={label}
                  data-testid="notice-muted-row"
                  data-kind={kind}
                  className="flex min-h-11 items-center justify-between gap-3 py-1"
                >
                  <span className="min-w-0 truncate text-sm">{label}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Unmute ${label}`}
                    data-testid="notice-unmute"
                    data-kind={kind}
                    className={TOUCH}
                    onClick={() => unmuteRow(kinds)}
                  >
                    Unmute
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
