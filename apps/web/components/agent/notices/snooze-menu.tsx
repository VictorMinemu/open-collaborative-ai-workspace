"use client";

import type { Notice } from "@ocw/contracts";
import { CalendarClock, CalendarDays, Clock3, type LucideIcon, Sunrise } from "lucide-react";
import { type ReactElement, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { wallTimeText } from "@/lib/clock";
import { useNoticeZone, useSnoozeNotice } from "@/lib/notice-queries";
import {
  calendarDayLabel,
  inPersonZone,
  localDateOf,
  type SnoozePresetKey,
  snoozePresets,
  untilText,
  zoneCity,
} from "../time";
import { SnoozePickDialog } from "./snooze-pick-dialog";

/** One preset row of the snooze menu: what it says, when it returns and that time in the person's words. */
export interface SnoozeMenuItem {
  key: SnoozePresetKey;
  testId: `snooze-${SnoozePresetKey}`;
  label: string;
  at: Date;
  /** The right-hand resolved time ("12:41", "Thu", "15 Dec"), with " ({city})" when the browser runs elsewhere. */
  resolved: string;
}

const LABELS: Record<SnoozePresetKey, () => string> = {
  "1h": () => "1 hour",
  tomorrow: () => `Tomorrow ${wallTimeText("9:00")}`,
  monday: () => `Next Monday ${wallTimeText("9:00")}`,
};

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The snooze menu's presets (07.24 D-07, D-18; UI-SPEC § 6.3, § 10.3), resolved in the person's zone by plan 06's
 * `snoozePresets`: 1 hour reads as the time it returns ("12:41", with its weekday when that is another day), Tomorrow
 * 9:00 as tomorrow's weekday ("Thu") and Next Monday 9:00 as its date ("15 Dec"). When the device runs in another zone
 * each resolved time says whose clock it is: "12:41 (Madrid)".
 */
export function snoozeMenuItems(now: Date, personZone: string, deviceZone: string | null): SnoozeMenuItem[] {
  const today = localDateOf(now, personZone);
  const year = inPersonZone(now, personZone).year;
  const city = deviceZone !== null && deviceZone !== personZone ? ` (${zoneCity(personZone)})` : "";
  return snoozePresets(now, personZone).map(({ key, at }) => {
    const day = calendarDayLabel(localDateOf(at, personZone), year); // "Thu 11 Dec"
    const weekday = day.slice(0, day.indexOf(" "));
    let resolved: string;
    if (key === "1h") {
      const p = inPersonZone(at, personZone);
      const time = wallTimeText(`${pad(p.hour)}:${pad(p.minute)}`);
      resolved = localDateOf(at, personZone) === today ? time : `${weekday} ${time}`;
    } else {
      resolved = key === "tomorrow" ? weekday : day.slice(day.indexOf(" ") + 1);
    }
    return { key, testId: `snooze-${key}`, label: LABELS[key](), at, resolved: `${resolved}${city}` };
  });
}

const ICONS: Record<SnoozePresetKey, LucideIcon> = {
  "1h": Clock3,
  tomorrow: Sunrise,
  monday: CalendarDays,
};

/**
 * Snooze (07.24 D-07, D-18; UI-SPEC § 6.3): "Snooze until" with the three presets and their resolved times in the
 * person's zone, then "Pick a date and time…" (`SnoozePickDialog`). A dropdown from its trigger on a desktop, a bottom
 * sheet on a phone; `sheet` opens it as a sheet without a trigger (from the row's More menu). Choosing a time snoozes at
 * once (`useSnoozeNotice`: optimistic, toast with Undo, rollback with its sentence); `onSnoozed` runs first, while the
 * row is still there (it moves focus before the row leaves).
 */
export function SnoozeMenu({
  notice,
  open,
  onOpenChange,
  trigger,
  sheet = false,
  onSnoozed,
}: {
  notice: Notice;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactElement;
  sheet?: boolean;
  onSnoozed?: () => void;
}) {
  const { snooze } = useSnoozeNotice();
  const { timeZone, browserZone } = useNoticeZone();
  const [picking, setPicking] = useState(false);
  const now = new Date();
  const items = snoozeMenuItems(now, timeZone, browserZone ?? null);

  const choose = (until: Date) => {
    onSnoozed?.();
    snooze({ notice, until, when: untilText(until, { timeZone, now: new Date(), browserZone }) });
  };

  return (
    <>
      <AiChatMenu
        trigger={trigger}
        title="Snooze until"
        open={open}
        onOpenChange={onOpenChange}
        testId="snooze-menu"
        sheet={sheet}
        labelled
        contentClassName="w-64"
      >
        {items.map((item) => {
          const Icon = ICONS[item.key];
          return (
            <AiChatMenuItem
              key={item.key}
              icon={<Icon />}
              testId={item.testId}
              trailing={item.resolved}
              onSelect={() => choose(item.at)}
            >
              {item.label}
            </AiChatMenuItem>
          );
        })}
        <AiChatMenuSeparator />
        <AiChatMenuItem icon={<CalendarClock />} testId="snooze-pick" onSelect={() => setPicking(true)}>
          Pick a date and time…
        </AiChatMenuItem>
      </AiChatMenu>
      <SnoozePickDialog open={picking} onOpenChange={setPicking} onPick={choose} />
    </>
  );
}
