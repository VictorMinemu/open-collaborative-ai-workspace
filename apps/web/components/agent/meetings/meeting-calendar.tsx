"use client";

import {
  CalendarEnrollment,
  CalendarMeetingList,
  LiveOccurrence,
  type MeetingAccount,
  MeetingAccounts,
  MeetingSourceId,
  type ModelRef,
} from "@ocw/contracts";
import { ChevronRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, isApiError } from "@/lib/api";
import {
  BriefContent,
  CalendarPreferences,
  EventPreferences,
  eventTime,
  meetingState,
  ReminderStatus,
} from "./meeting-brief";
import { MeetingAccountPicker, MeetingModel, sourceOf } from "./meeting-input";
import { action, lost, meetings, useMeetingRequest } from "./meeting-request";

export {
  BriefContent,
  CalendarPreferences,
  EventPreferences,
  meetingState,
  noticeStatus,
} from "./meeting-brief";

const eventPath = (id: string) => meetings + "/occurrences/" + id;
const noAccess = "This item is no longer available.";
type CalendarPage = { account: MeetingAccount; calendarId: string };

export function MeetingCalendar({ occurrenceId }: { occurrenceId: string | null }) {
  const [active, setActive] = useState(occurrenceId);
  const params = useSearchParams();
  const notice = active === occurrenceId ? params.get("notice") : null;
  const [selection, setSelection] = useState<CalendarPage | null>(null);
  if (active)
    return (
      <MeetingDetail
        key={active + (notice ?? "")}
        id={active}
        notice={notice}
        onBack={() => setActive(null)}
      />
    );
  return (
    <CalendarPicker
      initial={selection}
      onOpen={(source, id) => {
        setSelection(source);
        setActive(id);
      }}
    />
  );
}

function CalendarPicker({
  initial,
  onOpen,
}: {
  initial: CalendarPage | null;
  onOpen: (source: CalendarPage, id: string) => void;
}) {
  const name = useId();
  const [account, setAccount] = useState<MeetingAccount | null>(initial?.account ?? null);
  const [calendarId, setCalendarId] = useState(initial?.calendarId ?? "primary");
  const [list, setList] = useState<CalendarMeetingList | null>(null);
  const { busy, run, error, cancel } = useMeetingRequest();
  const load = useCallback(
    (source: CalendarPage, cursor?: string) =>
      void run(
        async (signal) => {
          const next = await api.post(meetings + "/calendar", {
            body: { ...sourceOf(source.account), calendarId: source.calendarId, cursor },
            signal,
            schema: CalendarMeetingList,
          });
          signal.throwIfAborted();
          setList((previous) =>
            cursor && previous && previous.calendar.id === next.calendar.id
              ? {
                  ...next,
                  items: [
                    ...previous.items.filter((i) => !next.items.some((n) => n.id === i.id)),
                    ...next.items,
                  ],
                }
              : next,
          );
        },
        () => setList(null),
      ),
    [run],
  );
  useEffect(() => {
    if (initial) load(initial);
  }, [initial, load]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) {
        cancel();
        setList(null);
      }
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [cancel]);
  const source =
    account && MeetingSourceId.safeParse(calendarId.trim()).success
      ? { account, calendarId: calendarId.trim() }
      : null;
  return (
    <section className="grid min-w-0 gap-4">
      <h2 className="font-medium text-lg">Upcoming meetings</h2>
      <MeetingAccountPicker
        kind="calendar"
        account={account}
        disabled={busy}
        onSelect={(value) => {
          setList(null);
          setAccount(value);
          setCalendarId("primary");
        }}
      />
      {account && (
        <div className="grid min-w-0 gap-3">
          <label htmlFor={name} className="grid min-w-0 gap-1 font-medium text-sm">
            Calendar
            <Input
              id={name}
              autoComplete="off"
              className="min-h-11"
              value={calendarId}
              disabled={busy}
              maxLength={256}
              onChange={(e) => {
                setList(null);
                setCalendarId(e.target.value);
              }}
            />
          </label>
          <p className="text-muted-foreground text-sm">
            Use primary or enter a calendar ID from the selected account. Opening a calendar leaves both
            schedules unchanged.
          </p>
          <Button
            variant="outline"
            className={action + " justify-self-start"}
            disabled={busy || !source}
            onClick={() => {
              if (source) load(source);
            }}
          >
            {list ? "Refresh meetings" : "Show meetings"}
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">Checking calendar…</p>}
      {source && list && (
        <>
          <Schedules
            busy={busy}
            calendar={list.calendar}
            onSaved={() => load(source)}
            onLost={() => setList(null)}
          />
          {!list.items.length ? (
            <p>No meetings on this calendar.</p>
          ) : (
            <ul className="min-w-0 divide-y">
              {list.items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-accent focus-visible:ring-2"
                    onClick={() => onOpen(source, item.id)}
                    disabled={busy}
                  >
                    <span className="grid min-w-0 flex-1 gap-1 [overflow-wrap:anywhere]">
                      {item.title}
                      <span className="text-muted-foreground text-sm">
                        {eventTime(item)}
                        {item.cancelled ? " · Canceled" : ""}
                      </span>
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {list.next && (
            <Button
              className={action}
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (list.next) load(source, list.next);
              }}
            >
              Show more meetings
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function Schedules({
  calendar,
  busy,
  onSaved,
  onLost,
}: {
  calendar: CalendarEnrollment;
  busy: boolean;
  onSaved: () => void;
  onLost: () => void;
}) {
  const edit = useMeetingRequest();
  const path = meetings + "/calendars/" + calendar.id;
  const failed = (err: unknown) => {
    if (lost(err)) onLost();
  };
  return (
    <div className="grid min-w-0 gap-2">
      <CalendarPreferences
        busy={edit.busy || busy}
        calendar={calendar}
        onChange={(name, value) =>
          void edit.run(async (signal) => {
            await api.patch(path, {
              body: { sourceVersion: calendar.sourceVersion, [name]: value },
              schema: CalendarEnrollment,
              signal,
            });
            signal.throwIfAborted();
            onSaved();
          }, failed)
        }
        onRemove={() => {
          if (
            window.confirm(
              "Stop both schedules, remove all meeting overrides and delete prepared briefs for this calendar?",
            )
          )
            void edit.run(async (signal) => {
              await api.del(path, { signal });
              signal.throwIfAborted();
              onSaved();
            }, failed);
        }}
      />
      {edit.error && <p role="alert">{edit.error}</p>}
    </div>
  );
}

type Current = { item: LiveOccurrence; account: MeetingAccount };
async function readCurrent(id: string, signal: AbortSignal, notice: string | null): Promise<Current> {
  // The occurrence alone may still be readable after a move. The server
  // compares the specific reminder to the current start under the same lock.
  const reference = notice === null ? "" : "?notice=" + encodeURIComponent(notice);
  const item = await api.get(eventPath(id) + reference, { signal, schema: LiveOccurrence });
  const { accounts } = await api.get(meetings + "/sources", { signal, schema: MeetingAccounts });
  const account = accounts.find(
    (a) => a.calendar && a.status === "connected" && a.version === item.calendar.sourceVersion,
  );
  if (!account) throw new Error(noAccess);
  signal.throwIfAborted();
  return { item, account };
}

function MeetingDetail({ id, notice, onBack }: { id: string; notice: string | null; onBack: () => void }) {
  const [current, setCurrent] = useState<Current | null>(null);
  const [status, setStatus] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [moved, setMoved] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const lastStart = useRef<string | null>(null);
  const { run, error, cancel, busy } = useMeetingRequest();
  const heading = useRef<HTMLHeadingElement>(null);
  const fail = useCallback((e: unknown) => {
    setPreparing(false);
    setChoosing(false);
    setCurrent(null);
    setStatus(
      lost(e) || (e instanceof Error && e.message === noAccess)
        ? noAccess
        : "Access changed. Check the meeting again.",
    );
  }, []);
  const refresh = useCallback(
    (fresh = false) => {
      if (fresh) {
        cancel();
        setCurrent(null);
        setPreparing(false);
        setChoosing(false);
      }
      void run(async (signal) => {
        const next = await readCurrent(id, signal, notice);
        setStatus("");
        const when = next.item.startsAt ?? next.item.date;
        if (lastStart.current && when !== lastStart.current) setMoved(true);
        lastStart.current = when;
        setCurrent(next);
      }, fail);
    },
    [id, notice, fail, run, cancel],
  );
  useEffect(() => {
    heading.current?.focus();
    refresh();
    const visibility = () => {
      if (document.hidden) {
        cancel();
        setCurrent(null);
        setChoosing(false);
        setPreparing(false);
      } else refresh(true);
    };
    const check = () => {
      if (!document.hidden) refresh();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", visibility);
    const timer = setInterval(check, 30_000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [cancel, refresh]);
  const item = current?.item;
  const deadline = item?.brief.state === "available" ? item.brief.expiresAt : null;
  useEffect(() => {
    if (!deadline) return;
    const timer = setTimeout(
      () => refresh(true),
      Math.max(1, Math.min(Date.parse(deadline) - Date.now(), 2_147_000_000)),
    );
    return () => clearTimeout(timer);
  }, [deadline, refresh]);
  function generate(model: ModelRef) {
    if (!item || busy) return;
    setPreparing(true);
    setMoved(false);
    void run(
      async (signal) => {
        const next = await api.post(eventPath(id) + "/brief", {
          body: { model, requestId: crypto.randomUUID(), revision: item!.revision },
          schema: LiveOccurrence,
          signal,
        });
        signal.throwIfAborted();
        setChoosing(false);
        setPreparing(false);
        setCurrent((was) => was && { ...was, item: next });
      },
      (err) => {
        if (lost(err) || isApiError(err, 409)) {
          fail(err);
          return;
        }
        setPreparing(false);
        setCurrent((was) => was && { ...was, item: { ...was.item, brief: { state: "unavailable" } } });
      },
    );
  }
  return (
    <section className="grid min-w-0 gap-4 [overflow-wrap:anywhere]">
      <Button className={action + " justify-self-start"} variant="outline" onClick={onBack}>
        Back to calendar
      </Button>
      <h2 ref={heading} tabIndex={-1} className="font-medium text-lg outline-none">
        {item?.title ?? "Meeting"}
      </h2>
      {!item && busy && <p role="status">Checking meeting…</p>}
      {status && <p role="alert">{status}</p>}
      {!status && error && <p role="alert">{error}</p>}
      {current && item && (
        <>
          <div className="grid gap-1">
            <p>{eventTime(item)}</p>
            <p className="text-muted-foreground text-sm">
              {current.account.serverName} · {current.account.label} · {item.calendar.calendarId}
            </p>
            <p role="status" className="font-medium text-sm">
              {meetingState(item, preparing, moved)}
            </p>
          </div>
          {!preparing && !moved && <BriefContent item={item} />}
          {!item.cancelled && (
            <>
              {choosing ? (
                <MeetingModel
                  label="Prepare brief"
                  busy={busy}
                  onGenerate={generate}
                  onCancel={() => {
                    cancel();
                    setChoosing(false);
                    setPreparing(false);
                    refresh(true);
                  }}
                />
              ) : (
                <Button
                  className={action + " justify-self-start"}
                  disabled={busy}
                  onClick={() => {
                    setMoved(false);
                    setChoosing(true);
                  }}
                >
                  {item.brief.state === "available" ? "Prepare again" : "Prepare brief"}
                </Button>
              )}
              <p className="text-muted-foreground text-sm">
                Your model receives the meeting details and relevant messages or cards you can read. Preparing
                once leaves schedules unchanged.
              </p>
              <EventPreferences
                item={item}
                busy={busy}
                onChange={(name, value) =>
                  void run(async (signal) => {
                    await api.patch(eventPath(id), {
                      body: { revision: item.revision, [name]: value },
                      schema: LiveOccurrence,
                      signal,
                    });
                    const next = await readCurrent(id, signal, notice);
                    setMoved(false);
                    setCurrent(next);
                  }, fail)
                }
              />
              {item.startsAt && <ReminderStatus id={id} />}
            </>
          )}
          <Schedules
            calendar={item.calendar}
            busy={busy}
            onSaved={() => refresh(true)}
            onLost={() => fail(new Error(noAccess))}
          />
        </>
      )}
      <Button
        variant="ghost"
        className={action + " justify-self-start"}
        disabled={busy}
        onClick={() => {
          setMoved(false);
          refresh(true);
        }}
      >
        Check meeting again
      </Button>
    </section>
  );
}
