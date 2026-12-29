"use client";
import {
  MeetingDraft,
  type MeetingMinutes,
  type MeetingReview,
  MeetingReviewStatus,
  minutesForRanges,
  PublicationField,
} from "@ocw/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { action, lost, meetings, useMeetingRequest } from "./meeting-request";
import { PublishDialog } from "./publish-dialog";

const labels = {
  summary: "Summary",
  decisions: "Decisions",
  tasks: "Proposed tasks",
  followUps: "Follow-ups",
  uncertainties: "Uncertainties",
};
type Change = { text?: string; owner?: string | null; due?: string | null };
export function editNote(
  doc: MeetingMinutes,
  key: PublicationField,
  index: number,
  change: Change,
): MeetingMinutes {
  return { ...doc, [key]: doc[key].map((line, i) => (i === index ? { ...line, ...change } : line)) };
}
export function removeNote(doc: MeetingMinutes, key: PublicationField, index: number): MeetingMinutes {
  return { ...doc, [key]: doc[key].filter((_, i) => i !== index) };
}
type EditorProps = {
  document: MeetingMinutes;
  rangeCount: number;
  onChange: (doc: MeetingMinutes) => void;
  onSave: () => void;
  onDiscard: () => void;
  busy: boolean;
  saved?: boolean;
  changed?: boolean;
};
export function ReviewEditor({
  document: doc,
  rangeCount,
  onChange,
  onSave,
  onDiscard,
  busy,
  saved = false,
  changed = true,
}: EditorProps) {
  const valid = minutesForRanges(rangeCount).safeParse(doc).success;
  const rowId = useId();
  const [keys, setKeys] = useState(
    () =>
      new Map(PublicationField.options.map((key) => [key, doc[key].map((_, i) => `${rowId}-${key}-${i}`)])),
  );
  const block = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);
  useEffect(() => {
    const key = focus.current;
    if (key && key in doc) {
      focus.current = null;
      block.current?.querySelector<HTMLElement>(`[data-section="${key}"]`)?.focus();
    }
  }, [doc]);
  return (
    <div className="grid min-w-0 gap-5" ref={block}>
      <p className="text-muted-foreground text-sm">
        Check the notes against your source before saving. Suggested only. No tasks have been assigned.
      </p>
      {PublicationField.options.map((key) => (
        <section className="grid min-w-0 gap-2" key={key}>
          <h3 className="font-medium outline-none focus-visible:underline" tabIndex={-1} data-section={key}>
            {labels[key]}
          </h3>
          {!doc[key].length && <p className="text-muted-foreground text-sm">None suggested.</p>}
          {doc[key].map((line, index) => {
            const task = key === "tasks" ? doc.tasks[index] : undefined;
            const edit = (change: Change) => onChange(editNote(doc, key, index, change));
            return (
              <div key={keys.get(key)?.[index]} className="grid min-w-0 gap-2 rounded-lg border p-3">
                <Textarea
                  aria-label={labels[key] + " " + (index + 1)}
                  className="min-h-20 resize-y text-base md:text-sm"
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  value={line.text}
                  maxLength={2048}
                  onChange={(e) => edit({ text: e.target.value })}
                />
                {task && (
                  <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                    <label htmlFor={rowId + "owner" + index} className="grid min-w-0 gap-1 text-sm">
                      Owner
                      <Input
                        id={rowId + "owner" + index}
                        className="min-h-11"
                        disabled={busy}
                        autoComplete="off"
                        maxLength={128}
                        value={task.owner ?? ""}
                        onChange={(e) => edit({ owner: e.target.value || null })}
                      />
                    </label>
                    <label htmlFor={rowId + "due" + index} className="grid min-w-0 gap-1 text-sm">
                      Due date
                      <Input
                        id={rowId + "due" + index}
                        className="min-h-11"
                        disabled={busy}
                        value={task.due ?? ""}
                        type="date"
                        onChange={(e) => edit({ due: e.target.value || null })}
                      />
                    </label>
                  </div>
                )}
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <p className="text-muted-foreground text-sm">
                    {line.citations.map((id) => "Source " + id.slice(1)).join(" · ")}
                  </p>
                  {(key !== "summary" || doc.summary.length > 1) && (
                    <Button
                      variant="ghost"
                      className={action}
                      disabled={busy}
                      onClick={() => {
                        focus.current = key;
                        setKeys((before) =>
                          new Map(before).set(
                            key,
                            (before.get(key) ?? []).filter((_, position) => position !== index),
                          ),
                        );
                        onChange(removeNote(doc, key, index));
                      }}
                    >
                      {task ? "Remove task" : "Remove note"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      ))}
      {!valid && <p role="alert">Check for empty lines, long notes or invalid dates.</p>}
      <div className="flex flex-wrap gap-2">
        <Button className={action} disabled={!valid || busy || !changed} onClick={onSave}>
          {saved ? "Save changes" : "Save reviewed draft"}
        </Button>
        <Button variant="outline" className={action} disabled={busy} onClick={onDiscard}>
          {changed ? "Discard changes" : "Close"}
        </Button>
      </div>
    </div>
  );
}

type Value = MeetingReview | MeetingDraft;
type Props = { initial: Value; onClose: (message?: string) => void };
const expired = "These notes are no longer available.";
const drafts = meetings + "/drafts";
export function ReviewNotes({ initial, onClose }: Props) {
  const [original, setOriginal] = useState(initial),
    [doc, setDoc] = useState(initial.document);
  const [stale, setStale] = useState(false);
  const [confirm, setConfirm] = useState<"delete" | "reload" | "discard" | null>(null);
  const [message, setMessage] = useState("");
  const draft = "id" in original ? original : null;
  const dirty = !draft || doc !== draft.document;
  const { busy, run, error } = useMeetingRequest();
  const unavailable = useCallback(() => onClose(expired), [onClose]);
  const save = (next: MeetingDraft) => {
    setOriginal(next);
    setDoc(next.document);
    setStale(false);
  };
  const failure = (err: unknown) => {
    if (lost(err)) unavailable();
    else if (isApiError(err, 409)) setStale(true);
  };
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    const leave = (e: MouseEvent) => {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        !(e.target instanceof Element)
      )
        return;
      const link = e.target.closest("a[href]");
      if (
        link &&
        link.getAttribute("target") !== "_blank" &&
        !window.confirm("Discard unsaved meeting notes?")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("click", leave, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("click", leave, true);
    };
  }, [dirty]);
  useEffect(() => {
    let expire: ReturnType<typeof setTimeout>;
    const checkExpiry = () => {
      const left = Date.parse(original.expiresAt) - Date.now();
      if (left <= 0) unavailable();
      else expire = setTimeout(checkExpiry, Math.min(2_147_000_000, left));
    };
    checkExpiry();
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    const check = async () => {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        if ("id" in original) {
          const response = await api.get(drafts + "/" + original.id, { schema: MeetingDraft, signal });
          if (!signal.aborted && response.revision !== original.revision) setStale(true);
        } else
          await api.post(meetings + "/review-status", {
            body: { proof: original.proof },
            schema: MeetingReviewStatus,
            signal,
          });
      } catch {
        if (!signal.aborted) unavailable();
      } finally {
        checking = false;
      }
    };
    const interval = setInterval(check, 30_000);
    window.addEventListener("focus", check);
    return () => {
      controller.abort();
      clearTimeout(expire);
      clearInterval(interval);
      window.removeEventListener("focus", check);
    };
  }, [original, unavailable]);
  const submit = () =>
    void run(async (signal) => {
      const next =
        "id" in original
          ? await api.patch(drafts + "/" + original.id, {
              body: { revision: original.revision, document: doc },
              schema: MeetingDraft,
              signal,
            })
          : await api.post(drafts, {
              body: { proof: original.proof, document: doc, confirm: true },
              schema: MeetingDraft,
              signal,
            });
      signal.throwIfAborted();
      save(next);
      setMessage("Draft saved. Only you can open it.");
    }, failure);
  const accept = () => {
    setConfirm(null);
    if (confirm === "discard") {
      onClose();
      return;
    }
    if (!draft) return;
    const path = drafts + "/" + draft.id;
    void run(async (signal) => {
      if (confirm === "delete") {
        await api.del(path + "?revision=" + draft.revision, { signal });
        signal.throwIfAborted();
        onClose("Draft deleted.");
      } else {
        const next = await api.get(path, { schema: MeetingDraft, signal });
        signal.throwIfAborted();
        save(next);
        setMessage("Current version loaded.");
      }
    }, failure);
  };
  const title =
    confirm === "delete"
      ? "Delete this draft?"
      : confirm === "reload"
        ? "Reload the saved version?"
        : "Discard unsaved changes?";
  return (
    <section className="grid min-w-0 gap-4">
      <h2 className="font-semibold text-lg">{draft ? "Reviewed draft" : "Review minutes"}</h2>
      <p className="text-muted-foreground text-sm">
        {draft ? "Only you can open this draft. It expires" : "Unsaved notes are held on this page until"}{" "}
        {dateTimeText(new Date(original.expiresAt))}.
      </p>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {stale && (
        <div className="grid gap-2 rounded-lg border p-3">
          <p role="alert">These notes changed. Your edits are still on this page.</p>
          {draft && (
            <Button className={action} variant="outline" onClick={() => setConfirm("reload")}>
              Reload current version
            </Button>
          )}
        </div>
      )}
      {draft && !dirty && !stale && (
        <div className="flex flex-wrap items-center gap-2">
          <PublishDialog key={draft.revision} draft={draft} onLost={unavailable} />
          <Button className={action} variant="ghost" disabled={busy} onClick={() => setConfirm("delete")}>
            Delete draft
          </Button>
        </div>
      )}
      <ReviewEditor
        key={draft?.revision ?? "unsaved"}
        document={doc}
        rangeCount={original.rangeCount}
        onChange={(next) => {
          setDoc(next);
          setMessage("");
        }}
        onSave={submit}
        onDiscard={() => (dirty ? setConfirm("discard") : onClose())}
        busy={busy}
        saved={Boolean(draft)}
        changed={dirty && !stale}
      />
      <Dialog
        open={Boolean(confirm)}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {confirm === "delete"
                ? "This deletes the private draft. Published channel copies stay in their channels."
                : "Your unsaved edits will be lost."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button className={action} variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button className={action} variant="destructive" onClick={accept}>
              {confirm === "delete" ? "Delete draft" : confirm === "reload" ? "Reload" : "Discard"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
