"use client";

import type { BriefSource, CalendarEnrollment, LiveOccurrence, NoticePreferences } from "@ocw/contracts";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { useNoticePreferences, useNotices } from "@/lib/notice-queries";
import { messagePath } from "@/lib/search-model";
import { action, field } from "./meeting-request";

const labels = { prepare: "Prepare upcoming briefs", remind: "Remind me 10 minutes before" };
type Preference = keyof typeof labels;
const preferences: Preference[] = ["prepare", "remind"];
type Settings<T> = { busy: boolean; onChange: (name: Preference, value: T) => void };
function localTime(iso: string, zone?: string | null) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone ?? undefined,
  }).format(new Date(iso));
}
export function eventTime(item: LiveOccurrence) {
  if (!item.startsAt) return "All-day · " + item.date;
  return localTime(item.startsAt, item.zone) + " · " + item.zone;
}

export function CalendarPreferences({
  calendar,
  busy,
  onChange,
  onRemove,
}: Settings<boolean> & {
  calendar: CalendarEnrollment;
  onRemove: () => void;
}) {
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-2 rounded-lg border p-3">
      <legend className="px-1 font-medium text-sm [overflow-wrap:anywhere]">
        Calendar · {calendar.calendarId}
      </legend>
      {preferences.map((key) => (
        <label key={key} className="flex min-h-11 items-center gap-3 text-sm">
          <input
            type="checkbox"
            className="size-5 shrink-0 accent-primary"
            checked={calendar[key]}
            onChange={(e) => onChange(key, e.target.checked)}
          />
          {labels[key]}
        </label>
      ))}
      <p className="text-muted-foreground text-sm">
        Automatic briefs use your default model and count toward your limits. Reminders work independently.
        Individual meetings can override these settings.
      </p>
      <Button variant="outline" className={action + " justify-self-start"} onClick={onRemove}>
        Stop all schedules
      </Button>
    </fieldset>
  );
}

export function EventPreferences({
  item,
  busy,
  onChange,
}: Settings<boolean | null> & { item: LiveOccurrence }) {
  if (item.cancelled) return null;
  if (!item.startsAt)
    return (
      <p className="text-muted-foreground text-sm">
        All-day meetings have no timed alerts. You can prepare a brief now.
      </p>
    );
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-3">
      <legend className="mb-2 font-medium">This meeting</legend>
      {preferences.map((key) => {
        const at = key === "prepare" ? item.prepareAt : item.notifyAt;
        return (
          <div key={key} className="grid min-w-0 gap-1">
            <label className="grid min-w-0 gap-1 text-sm">
              {key === "prepare" ? "Prepare a brief" : labels[key]}
              <select
                className={field}
                value={item[key] === null ? "inherit" : item[key] ? "on" : "off"}
                onChange={(e) => onChange(key, e.target.value === "inherit" ? null : e.target.value === "on")}
              >
                <option value="inherit">Use calendar setting ({item.calendar[key] ? "On" : "Off"})</option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </label>
            {at && (
              <p className="text-muted-foreground text-sm">
                {key === "prepare" ? "Prepare at " : "Remind at "}
                <time dateTime={at}>
                  {localTime(at, item.zone)} · {item.zone}
                </time>
              </p>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

export function noticeStatus(prefs: NoticePreferences, until: string | null) {
  if (prefs.mutedKinds.includes("meeting.due")) return "Meeting reminders are muted.";
  if (until) return "This reminder is snoozed until " + localTime(until) + ".";
  if (prefs.digestEnabled)
    return (
      "Reminders go to your digest at " +
      prefs.digestTime +
      (prefs.timeZone ? " · " + prefs.timeZone : "") +
      "."
    );
  return "Reminders appear in Notices when the current time and access still match.";
}

export function ReminderStatus({ id }: { id: string }) {
  const prefs = useNoticePreferences();
  const snoozed = useNotices("snoozed");
  const entry = snoozed.data?.pages
    .flatMap((p) => p.items)
    .find((n) => n.link?.kind === "meeting" && n.link.occurrenceId === id);
  const incomplete = Boolean(!entry && snoozed.hasNextPage);
  return (
    <aside className="grid gap-1 text-muted-foreground text-sm">
      <p>
        {prefs.data && !prefs.isError && !snoozed.isError
          ? noticeStatus(prefs.data, entry?.snoozedUntil ?? null)
          : "Reminder preferences unavailable."}
        {incomplete && " Open Notices to check earlier snoozes."}
      </p>
      <Link
        href="/agent/notices"
        className="inline-flex min-h-11 items-center justify-self-start font-medium text-foreground underline underline-offset-4"
      >
        Manage notices
      </Link>
    </aside>
  );
}

export function meetingState(item: LiveOccurrence, preparing: boolean, moved: boolean) {
  if (item.cancelled) return "Canceled";
  if (moved) return "Event moved";
  if (preparing) return "Preparing";
  if (item.brief.state === "available") return "Ready";
  if (item.brief.state === "unavailable") return "Brief unavailable";
  return "Waiting for changes";
}

const sections = {
  summary: "Agenda and context",
  questions: "Questions",
  actions: "Next steps",
  uncertainties: "Uncertainties",
};
function sourcePath(source: BriefSource) {
  if (source.kind === "event") return null;
  return messagePath(
    { id: source.conversationId, kind: source.conversationKind },
    source.messageId,
    source.kind === "card" ? source.messageId : source.threadRootId,
  );
}
export function BriefContent({ item }: { item: LiveOccurrence }) {
  const { brief } = item;
  if (item.cancelled || brief.state === "empty") return null;
  if (brief.state === "unavailable")
    return (
      <p className="text-muted-foreground text-sm">
        Brief unavailable. Recheck access or prepare a new brief.
      </p>
    );
  return (
    <article className="grid min-w-0 gap-4 rounded-lg bg-muted/50 p-4 [overflow-wrap:anywhere]">
      <h3 className="font-medium">Private brief</h3>
      {(Object.keys(sections) as (keyof typeof sections)[]).map((key) => {
        const lines = brief.document[key];
        if (!lines.length) return null;
        return (
          <section className="grid gap-2" key={key}>
            <h4 className="font-medium text-sm">{sections[key]}</h4>
            <ul className="grid gap-2">
              {lines.map((line, index) => (
                <li key={key + "-" + String(index + 1)}>
                  {line.text}
                  <span className="ml-1 text-muted-foreground text-sm">
                    {line.citations.map((c) => "Source " + c.slice(1)).join(", ")}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <section className="border-t pt-3">
        <h4 className="font-medium text-sm">Sources</h4>
        <ul className="grid text-sm">
          {brief.sources.map((source) => {
            const name =
              "Source " +
              source.citation.slice(1) +
              " · " +
              { event: "Calendar event", message: "Message", card: "Board card" }[source.kind];
            const href = sourcePath(source);
            return (
              <li className="flex min-h-11 items-center" key={source.citation}>
                {href ? (
                  <Link
                    className="inline-flex min-h-11 items-center underline underline-offset-4"
                    href={href}
                  >
                    {name}
                  </Link>
                ) : (
                  name
                )}
              </li>
            );
          })}
        </ul>
      </section>
      <p className="text-muted-foreground text-sm">
        Available to you until {localTime(brief.expiresAt)}, while you can open the sources.
      </p>
    </article>
  );
}
