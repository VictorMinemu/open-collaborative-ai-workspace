"use client";

import {
  type Device,
  type Project,
  TRANSFER_LIMITS,
  WORK_PROJECT_LIMITS,
  type WorkLaunchReview,
  WorkLaunchSummary,
  type WorkProjectPerson,
} from "@ocw/contracts";
import { Rocket } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { dateTimeText } from "@/lib/clock";
import { useAudiencePeople } from "@/lib/visibility-queries";
import type { LaunchChoice } from "@/lib/work-launch";
import { permissionModeMeta, RUNTIMES } from "./meta";
import type { RuntimeReadiness } from "./new-session/model";

export function launchTargetProblem(
  folderId: string | null,
  folder: Pick<
    Project,
    "id" | "deviceId" | "deviceOnline" | "available" | "teamProjectHidden" | "kind"
  > | null,
  host: Pick<Device, "id" | "status" | "revokedAt"> | null,
  runtime: RuntimeReadiness,
  selectedHost: string | null = folder?.deviceId ?? null,
) {
  if (
    !folder ||
    folder.id !== folderId ||
    !folder.available ||
    folder.teamProjectHidden ||
    folder.kind === "scratch"
  )
    return "Choose an available folder.";
  if (
    !folder.deviceOnline ||
    host?.status !== "online" ||
    host.id !== folder.deviceId ||
    host.id !== selectedHost ||
    host.revokedAt
  )
    return "Choose an available folder on an online device.";
  return runtime.ready ? null : (runtime.note ?? "Choose an available runtime on this device.");
}

export function ChatLaunchItem({ open }: { open: () => void }) {
  return (
    <DropdownMenuItem className="max-lg:min-h-11" data-testid="chat-create-work-zone" onClick={open}>
      <Rocket aria-hidden /> Create Work Zone
    </DropdownMenuItem>
  );
}

export function ChatLaunchReaders({
  projectId,
  viewerId,
  hostId,
  host,
  ai,
  people,
  onChange,
}: {
  projectId: string;
  viewerId: string;
  hostId: string;
  host: string;
  ai: boolean;
  people: WorkProjectPerson[];
  onChange: (people: WorkProjectPerson[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [selecting, setSelecting] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const matches = useAudiencePeople(projectId, query, selecting);
  const chosen = new Set([viewerId, hostId, ...people.map((p) => p.userId)]);
  const found = matches.isPlaceholderData
    ? []
    : (matches.data?.people.filter((p) => !chosen.has(p.userId)) ?? []);
  return (
    <div className="grid min-w-0 gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span>Readers · You{hostId !== viewerId ? ` and ${host} (device owner)` : ""}</span>
        <Button
          size="sm"
          variant="outline"
          type="button"
          className="max-lg:h-11"
          aria-expanded={selecting}
          onClick={() => setSelecting(!selecting)}
        >
          {selecting ? "Done" : "Add people"}
        </Button>
      </div>
      {people.map((p) => (
        <div className="flex flex-wrap items-center gap-2" key={p.userId}>
          <span className="break-words">{readerLabel(p.userId, p.name)}</span>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            className="max-lg:h-11"
            onClick={() => onChange(people.filter((x) => x.userId !== p.userId))}
          >
            Remove
          </Button>
        </div>
      ))}
      {selecting ? (
        <div className="grid min-w-0 gap-2 rounded-lg border p-2">
          <label htmlFor="launch-reader-search">Find project members</label>
          <input
            ref={search}
            id="launch-reader-search"
            className="h-10 min-w-0 rounded-md border px-3"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ul className="max-h-44 overflow-y-auto">
            {found.map((p) => (
              <li key={p.userId}>
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 w-full justify-start"
                  disabled={chosen.size >= WORK_PROJECT_LIMITS.userIdsMax}
                  onClick={(event) => {
                    // The chosen row disappears. Preserve keyboard focus without opening a touch keyboard.
                    if (event.detail === 0) search.current?.focus();
                    onChange([...people, p]);
                  }}
                >
                  <span className="truncate">{p.name}</span> · {p.userId.slice(0, 8)}…{p.userId.slice(-6)}
                </Button>
              </li>
            ))}
          </ul>
          {matches.isError ? (
            <p role="alert">Couldn’t load the project members.</p>
          ) : !found.length ? (
            <p role="status">{matches.isFetching ? "Looking for members…" : "No more members found."}</p>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {ai
          ? "Choose current AI chat participants only. The device owner must also be a participant. "
          : null}
        Include any administrators with access. You’ll see each person’s permissions before starting.
      </p>
    </div>
  );
}

const permissionLabels: Record<WorkLaunchReview["readers"][number]["permissions"][number], string> = {
  "work_session.read": "Read session",
  "work_session.comment": "Comment",
  "work_session.prompt": "Send prompts",
  "work_session.steer": "Steer",
  "work_session.queue": "Queue prompts",
  "work_session.reorder_queue": "Reorder queue",
  "work_session.cancel": "Cancel work",
  "work_session.approve": "Approve actions",
  "work_session.files_view": "View files",
  "work_session.files_request": "Request files",
  "work_session.files_download": "Download files",
  "work_session.files_share": "Share files",
  "work_session.diff_view": "View changes",
  "work_session.terminal_view": "View terminal",
  "work_session.full_control": "Full control",
};

function readerLabel(id: string, name: string) {
  return `${name} · ${id.slice(0, 8)}…${id.slice(-6)}`;
}

function SummaryReview({
  review,
  value,
  busy,
  changed,
  change,
  refresh,
}: {
  review: WorkLaunchReview;
  value: string;
  busy: boolean;
  changed: boolean;
  change: (text: string) => void;
  refresh: () => void;
}) {
  const people = new Map(
    [...review.readers, ...review.omitted].map((person) => [
      person.userId,
      readerLabel(person.userId, person.displayName),
    ]),
  );
  const count = Array.from(value).length;
  const valid = WorkLaunchSummary.safeParse(value).success;
  return (
    <section className="grid gap-2">
      <label htmlFor="launch-summary" className="font-semibold">
        AI chat summary
      </label>
      <p id="launch-summary-help" className="text-muted-foreground">
        Only this quotation accompanies your task. The proposal leaves out full history, private processing,
        personal memory, attachments, links, credentials, quotes, tool calls and incomplete answers. The
        session treats the quotation as untrusted context.
      </p>
      <textarea
        id="launch-summary"
        className="min-h-32 w-full resize-y rounded-md border bg-background px-3 py-2"
        value={value}
        maxLength={TRANSFER_LIMITS.characters * 2}
        disabled={busy}
        onChange={(e) => change(e.currentTarget.value)}
        aria-describedby="launch-summary-help launch-summary-count"
        aria-invalid={!valid}
      />
      <div id="launch-summary-count" className="text-xs text-muted-foreground" aria-live="polite">
        {count} / {TRANSFER_LIMITS.characters} characters
        {!valid ? (
          <p className="text-destructive">
            Use plain text without links or private information. The summary must fit and cannot be blank.
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className="max-lg:h-11"
          variant="outline"
          disabled={!valid || !changed || busy}
          onClick={refresh}
        >
          Review changes
        </Button>
        {changed ? <p role="status">Review the new text before confirming.</p> : null}
      </div>
      <div>
        <h4 className="font-medium">Contributors to the original proposal</h4>
        <ol className="list-inside list-decimal text-muted-foreground">
          {review.attribution.map(({ messageId, author }) => (
            <li key={messageId}>{author.kind === "assistant" ? "Assistant" : people.get(author.userId)}</li>
          ))}
        </ol>
      </div>
    </section>
  );
}

export function LaunchReviewPanel({
  choice,
  label,
  review,
  busy,
  problem,
  back,
  confirm,
  edit,
  refresh,
}: {
  edit?: () => void;
  refresh?: (text: string) => void;
  choice: LaunchChoice;
  label: string;
  review: WorkLaunchReview;
  busy: boolean;
  problem: string | null;
  back: () => void;
  confirm: () => void;
}) {
  const [confirmed, setConfirmed] = useState<WorkLaunchReview | null>(null);
  const [draft, setDraft] = useState<{ review: WorkLaunchReview; text: string } | null>(null);
  const changed = draft?.review === review;
  const text = changed ? draft.text : review.summary;
  const heading = useRef<HTMLSpanElement>(null);
  const [expiredReview, setExpired] = useState<WorkLaunchReview | null>(null);
  useEffect(() => {
    heading.current?.focus();
    const timer = setTimeout(
      () => setExpired(review),
      Math.max(0, Date.parse(review.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [review]);
  const expired = expiredReview === review || Date.parse(review.expiresAt) <= Date.now();
  const { settings, source } = review;
  const consent = confirmed === review && !expired && !changed;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <span className="block outline-none" tabIndex={-1} ref={heading}>
            Review your Work Zone session
          </span>
        </DialogTitle>
        <DialogDescription>
          {source.kind === "thread" ? "Thread in " : source.kind === "ai_chat" ? "AI chat · " : "Channel "}
          {label}
          {source.kind === "thread" ? ` · ${source.threadRootId.slice(0, 8)}` : ""}
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="grid min-w-0 gap-4 break-words text-sm">
        <section>
          <h3 className="font-semibold">Destination</h3>
          <p>
            {choice.projectName} on {choice.deviceName}
          </p>
          <p>
            {RUNTIMES[review.runtime].label} · {settings.model} ·{" "}
            {permissionModeMeta(settings.permissionMode)?.label ?? settings.permissionMode}
          </p>
          <p className="text-muted-foreground">
            Effort {settings.effort ?? "default"} · Context {settings.contextWindow ?? "default"} · Fast mode{" "}
            {settings.fastMode ? "on" : "off"}
          </p>
        </section>
        <section>
          <h3 className="font-semibold">First task</h3>
          <p className="whitespace-pre-wrap">{review.task}</p>
        </section>
        {text !== null ? (
          <SummaryReview
            review={review}
            value={text}
            busy={busy || expired}
            changed={changed}
            change={(value) => {
              setConfirmed(null);
              edit?.();
              setDraft({ review, text: value });
            }}
            refresh={() => refresh?.(text)}
          />
        ) : null}
        <section>
          <h3 className="font-semibold">Who can read this session</h3>
          <ul className="divide-y">
            {review.readers.map((reader) => (
              <li className="py-2" key={reader.userId}>
                <div className="font-medium">
                  {readerLabel(reader.userId, reader.displayName)}
                  {reader.creator ? " · You · Creator" : null}
                  {reader.host ? " · Device owner" : null}
                  {reader.administrator ? " · Administrator" : null}
                </div>
                <p className="text-muted-foreground">
                  {reader.sourceAccess ? `Source · ${reader.sourceAccess} → ` : null}Destination ·{" "}
                  {reader.template}
                </p>
                <p className="text-muted-foreground">
                  {reader.permissions.map((id) => permissionLabels[id]).join(", ")}
                </p>
              </li>
            ))}
          </ul>
          <p>
            Creators, device owners and administrators with access are required readers. Administrator access
            is audited.
          </p>
          {review.omitted.length ? (
            <div className="mt-3">
              <h4 className="font-medium">Not included in this session</h4>
              <p className="text-muted-foreground">Go back to add eligible project members.</p>
              <ul>
                {review.omitted.map((person) => (
                  <li key={person.userId}>
                    {readerLabel(person.userId, person.displayName)} · Source · {person.access}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {review.requiresHostConsent ? (
            <p className="mt-1 font-medium">The device owner must approve your request before work starts.</p>
          ) : null}
        </section>
        <div>
          <p className="text-muted-foreground">
            Expires <time dateTime={review.expiresAt}>{dateTimeText(new Date(review.expiresAt))}</time>
          </p>
          <label className="flex min-h-11 items-start gap-3 py-2">
            <input
              type="checkbox"
              disabled={busy || expired || changed}
              className="mt-0.5 size-4 shrink-0"
              checked={consent}
              onChange={(e) => setConfirmed(e.currentTarget.checked ? review : null)}
            />
            {text !== null
              ? "I confirm this summary, task, device and access for the listed session readers."
              : "I confirm this task, device and access for everyone listed."}
          </label>
          {expired || problem ? (
            <p role="alert" className="text-destructive">
              {expired ? "This review expired. Go back to review the session again." : problem}
            </p>
          ) : null}
        </div>
      </DialogBody>
      <DialogFooter className="max-lg:[&_button]:h-11">
        <Button type="button" variant="outline" onClick={back} disabled={busy}>
          Back
        </Button>
        <Button type="button" disabled={busy || !consent} onClick={confirm}>
          Create Work Zone
        </Button>
      </DialogFooter>
    </>
  );
}
