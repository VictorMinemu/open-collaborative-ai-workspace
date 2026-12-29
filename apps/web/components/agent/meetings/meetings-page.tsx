"use client";
import {
  type AudioSubmission,
  MeetingDraft,
  MeetingDraftList,
  MeetingReview,
  type RecordingSelection,
} from "@ocw/contracts";
import { CalendarDays, ChevronRight, Mic } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { useMe } from "@/lib/queries";
import { AgentPagePane } from "../agent-page-pane";
import { discardAudio, MeetingAudio } from "./meeting-audio";
import { MeetingCalendar } from "./meeting-calendar";
import { MeetingModel, RecordingInput } from "./meeting-input";
import { action, lost, meetings, useMeetingRequest } from "./meeting-request";
import { ReviewNotes } from "./meeting-review";

type Props = { backHref: string | null; occurrenceId: string | null };
type Source =
  | { source: "recording"; recording: RecordingSelection }
  | { source: "audio"; audio: AudioSubmission };
type Page =
  | { step: "recordings" | "drafts" | "audio" | "upcoming" }
  | { step: "generate"; selection: Source; title: string }
  | { step: "review"; value: MeetingReview | MeetingDraft };
const tabs = { upcoming: "Upcoming", recordings: "Recordings", drafts: "Reviewed drafts" };
export function MeetingsPage({ backHref, occurrenceId }: Props) {
  const me = useMe({ enabled: false });
  if (!me.data || me.isError)
    return (
      <AgentPagePane page="meetings" title="Meetings" icon={CalendarDays} status="" backHref={backHref}>
        <p>Sign in to see your meetings.</p>
      </AgentPagePane>
    );
  return (
    <MemberMeetings
      key={[me.data.organization.id, me.data.user.id, occurrenceId].join("/")}
      backHref={backHref}
      occurrenceId={occurrenceId}
    />
  );
}
function MemberMeetings({ backHref, occurrenceId }: Props) {
  const [page, setPage] = useState<Page>({ step: occurrenceId ? "upcoming" : "recordings" });
  const [status, setStatus] = useState("");
  const heading = useRef<HTMLDivElement>(null);
  const lastSource = useRef<"recordings" | "drafts">("recordings");
  const close = useCallback((message = "") => {
    setPage({ step: lastSource.current });
    setStatus(message);
  }, []);
  const reset = useCallback(() => {
    setPage({ step: "recordings" });
    setStatus("");
  }, []);
  useEffect(() => {
    if (page) heading.current?.focus();
  }, [page]);
  useEffect(() => {
    const clear = () => reset();
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, [reset]);
  const buttons = page.step === "recordings" || page.step === "drafts" || page.step === "upcoming";
  return (
    <AgentPagePane page="meetings" title="Meetings" icon={CalendarDays} status={status} backHref={backHref}>
      <div className="grid min-w-0 gap-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {buttons && (
          <nav aria-label="Meeting views" className="flex min-w-0 flex-wrap gap-1 border-b pb-2">
            {(Object.keys(tabs) as (keyof typeof tabs)[]).map((step) => (
              <Button
                className={action}
                key={step}
                aria-pressed={page.step === step}
                variant={page.step === step ? "secondary" : "ghost"}
                onClick={() => {
                  setPage({ step });
                  setStatus("");
                }}
              >
                {tabs[step]}
              </Button>
            ))}
          </nav>
        )}
        {status && <p className="rounded-md bg-muted px-3 py-2 text-sm">{status}</p>}
        <div className="grid min-w-0 gap-4 outline-none" ref={heading} tabIndex={-1}>
          {page.step === "recordings" && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-medium text-lg">Recordings</h2>
                <Button className={action} variant="outline" onClick={() => setPage({ step: "audio" })}>
                  <Mic aria-hidden />
                  Upload audio
                </Button>
              </div>
              <RecordingInput
                onSelect={(recording, title) =>
                  setPage({ step: "generate", selection: { source: "recording", recording }, title })
                }
              />
            </>
          )}
          {page.step === "upcoming" && <MeetingCalendar occurrenceId={occurrenceId} />}
          {page.step === "drafts" && (
            <ReviewedList
              onOpen={(value) => {
                lastSource.current = "drafts";
                setPage({ step: "review", value });
                setStatus("");
              }}
            />
          )}
          {page.step === "audio" && (
            <MeetingAudio
              onCancel={reset}
              onReady={(audio) =>
                setPage({ step: "generate", selection: { source: "audio", audio }, title: "Audio processed" })
              }
            />
          )}
          {page.step === "generate" && (
            <GenerateReview
              selection={page.selection}
              title={page.title}
              onCancel={reset}
              onReady={(value) => {
                lastSource.current = "recordings";
                setPage({ step: "review", value });
                setStatus("");
              }}
            />
          )}
          {page.step === "review" && <ReviewNotes initial={page.value} onClose={close} />}
        </div>
      </div>
    </AgentPagePane>
  );
}

function GenerateReview({
  selection,
  title,
  onCancel,
  onReady,
}: {
  selection: Source;
  title: string;
  onCancel: () => void;
  onReady: (result: MeetingReview) => void;
}) {
  const { busy, error, run, cancel } = useMeetingRequest();
  const submitted = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // React replays effects on the same page in development. Wipe only when
      // the selection is actually released.
      queueMicrotask(() => {
        if (!mounted.current && selection.source === "audio") {
          selection.audio.fragments.length = 0;
          if (!submitted.current) discardAudio(selection.audio.id);
        }
      });
    };
  }, [selection]);
  return (
    <section className="grid min-w-0 gap-4">
      <h2 className="font-medium text-lg [overflow-wrap:anywhere]">{title}</h2>
      <p className="text-muted-foreground text-sm">
        Review your minutes here before saving. Nothing is shared and no tasks are created.
      </p>
      {error && <p role="alert">{error}</p>}
      <MeetingModel
        label="Generate minutes"
        busy={busy}
        onCancel={() => {
          cancel();
          onCancel();
        }}
        onGenerate={(model) =>
          void run(
            async (signal) => {
              const result = await api.post(meetings + "/minutes", {
                body: { ...selection, model, requestId: crypto.randomUUID() },
                signal,
                schema: MeetingReview,
              });
              signal.throwIfAborted();
              submitted.current = true;
              onReady(result);
            },
            (err) => {
              if (lost(err)) onCancel();
            },
          )
        }
      />
    </section>
  );
}

function ReviewedList({ onOpen }: { onOpen: (draft: MeetingDraft) => void }) {
  const [items, setItems] = useState<ReturnType<typeof MeetingDraftList.parse>["items"]>([]);
  const { run, error, busy } = useMeetingRequest();
  const path = meetings + "/drafts";
  useEffect(() => {
    void run(async (signal) => {
      const result = await api.get(path, { signal, schema: MeetingDraftList });
      signal.throwIfAborted();
      setItems(result.items);
    });
  }, [run, path]);
  return (
    <section className="grid min-w-0 gap-3">
      <h2 className="font-medium text-lg">Reviewed drafts</h2>
      <p className="text-muted-foreground text-sm">
        Private to you for 30 days. Delete a draft at any time. A channel keeps any copy you published.
      </p>
      {error && <p role="alert">{error}</p>}
      {busy && !items.length ? (
        <p>Checking your drafts…</p>
      ) : !items.length && !error ? (
        <p>No reviewed drafts yet.</p>
      ) : null}
      <ul className="min-w-0 divide-y">
        {items.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              disabled={busy}
              className="flex min-h-11 w-full min-w-0 items-center justify-between gap-3 rounded-lg px-2 py-3 text-left hover:bg-accent focus-visible:ring-2"
              onClick={() =>
                void run(
                  async (signal) => {
                    const next = await api.get(path + "/" + item.id, { signal, schema: MeetingDraft });
                    signal.throwIfAborted();
                    onOpen(next);
                  },
                  () => setItems([]),
                )
              }
            >
              <span className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
                {item.title}
                <span className="text-muted-foreground text-sm">
                  {dateTimeText(new Date(item.updatedAt))} · Revision {item.revision}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
