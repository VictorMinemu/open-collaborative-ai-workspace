"use client";
import {
  EventTypes,
  reviewChoiceLabel,
  TRANSFER_LIMITS,
  type TransferChoices,
  type TransferConfirm,
  type TransferResult,
  type TransferReview,
  type TransferSource,
  TransferText,
  topic,
} from "@ocw/contracts";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import {
  type Draft,
  emptyDraft,
  postSelection,
  reviewedSelection,
  selectExcerpt,
  type TransferMode,
  transferHref,
  transferRequests,
} from "@/lib/transfer-queries";
import { TransferReviewPanel } from "./transfer-review";

const field =
  "min-h-11 w-full min-w-0 rounded-lg border bg-background px-3 py-2 text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 sm:text-sm";
const label = "grid min-w-0 gap-2 font-medium text-[13px]";
const unavailable = "This conversation or audience is unavailable.";
const stale = "The conversation or audience changed. Review the selection again.";
type Properties = { mode: TransferMode; source: TransferSource; onClose: () => void };
const buttons = "h-auto whitespace-normal py-2 max-lg:min-h-11";
type EditorProps = {
  mode: TransferMode;
  choices: TransferChoices;
  draft: Draft;
  busy: boolean;
  update: (next: Draft) => void;
  review: () => void;
};
export function TransferEditor({ mode, choices, draft, busy, update, review }: EditorProps) {
  const people = mode === "invite" ? choices.people : choices.agents;
  const selected = people.find((p) => p.id === draft.recipient);
  const invite = mode === "invite";
  const slots = TRANSFER_LIMITS.characters - Array.from(draft.text).length;
  const safe = TransferText.safeParse(draft.text).success;
  const countId = useId();
  const [filter, setFilter] = useState("");
  const match = (s: string) => s.toLocaleLowerCase().includes(filter.toLocaleLowerCase());
  const excerpts = choices.excerpts.filter((e) => match(e.text));
  return (
    <>
      <DialogBody className="grid min-w-0 gap-4 px-4 text-sm sm:px-6">
        <label className={label}>
          {invite ? "Invite a colleague" : "Hand off to a team bot"}
          <select
            className={field}
            value={draft.recipient}
            onChange={(e) => update({ ...draft, recipient: e.target.value })}
            disabled={busy || !people.length}
          >
            <option value="">{invite ? "Choose a colleague" : "Choose a team bot"}</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {reviewChoiceLabel(person)}
              </option>
            ))}
          </select>
        </label>
        {selected?.detail && (
          <p className="-mt-2 wrap-anywhere text-muted-foreground text-xs">
            <bdi>{reviewChoiceLabel(selected)}</bdi>
          </p>
        )}
        {!people.length && (
          <p role="status">
            {invite ? "No colleague is available to invite." : "No team bot is available for this hand-off."}
          </p>
        )}
        <label className={label}>
          Message to share
          <textarea
            aria-describedby={countId}
            rows={5}
            className={field}
            value={draft.text}
            disabled={busy}
            onChange={(e) => update({ ...draft, text: e.target.value })}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div id={countId} role="status" className="-mt-2 text-muted-foreground text-xs tabular-nums">
          {slots < 0
            ? `Remove ${Math.abs(slots).toLocaleString("en-US")} characters.`
            : `${slots.toLocaleString("en-US")} characters remaining`}
          {draft.text && !safe && slots >= 0 && (
            <p className="mt-1 text-destructive">
              Use plain text without links, mentions, addresses or private information.
            </p>
          )}
        </div>
        {choices.references.length > 0 && (
          <fieldset disabled={busy}>
            <legend className="mb-2 font-medium text-[13px]">
              Choose links · {draft.references.length} selected
            </legend>
            {choices.references.map(({ id, revision, label }) => {
              const active = draft.references.some((r) => r.id === id);
              return (
                <label key={id} className="flex min-h-11 items-start gap-2 py-3">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0"
                    checked={active}
                    disabled={!active && draft.references.length >= TRANSFER_LIMITS.references}
                    onChange={(e) =>
                      update({
                        ...draft,
                        references: e.target.checked
                          ? [...draft.references, { id, revision }]
                          : draft.references.filter((r) => r.id !== id),
                      })
                    }
                  />
                  <bdi className="min-w-0 wrap-anywhere">{label}</bdi>
                </label>
              );
            })}
          </fieldset>
        )}
        <details>
          <summary className="min-h-11 cursor-pointer py-3 font-medium text-[13px]">
            Choose visible excerpts · {draft.excerpts.length} selected
          </summary>
          {choices.excerpts.length > 6 && (
            <label className={label}>
              Find an excerpt
              <input
                className={field}
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                disabled={busy}
              />
            </label>
          )}
          {!excerpts.length && (
            <p className="text-muted-foreground text-sm">No visible excerpts to select.</p>
          )}
          {excerpts.map((item) => {
            const selected = draft.excerpts.some((row) => row.id === item.id);
            return (
              <label key={item.id} className="flex min-h-11 items-start gap-2 border-t py-3">
                <input
                  type="checkbox"
                  checked={selected}
                  className="mt-0.5 size-4 shrink-0"
                  disabled={busy || (!selected && draft.excerpts.length >= TRANSFER_LIMITS.excerpts)}
                  onChange={(e) => update(selectExcerpt(draft, item, e.target.checked))}
                />
                <span className="min-w-0 wrap-anywhere whitespace-pre-wrap" dir="auto">
                  {item.text}
                </span>
              </label>
            );
          })}
        </details>
      </DialogBody>
      <DialogFooter className="px-4 pb-[max(12px,env(safe-area-inset-bottom))] sm:px-6">
        <Button
          className={buttons}
          type="button"
          disabled={busy || !safe || !people.some((p) => p.id === draft.recipient)}
          onClick={review}
        >
          {busy ? "Reviewing…" : invite ? "Review invitation" : "Review hand-off"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function TransferDialog({ mode, source, onClose }: Properties) {
  const me = useMe({ enabled: false });
  const who = me.isError ? null : me.data;
  const session = who?.sessionId;
  const current = useRef(session);
  const close = useRef(onClose);
  close.current = onClose;
  const organizationId = who?.organization.id;
  const sourceId = source.kind === "conversation" ? source.conversationId : source.taskId;
  const selected = useMemo<TransferSource>(
    () =>
      source.kind === "conversation"
        ? { kind: "conversation", conversationId: sourceId }
        : { kind: "task", taskId: sourceId },
    [source.kind, sourceId],
  );
  const [choices, setChoices] = useState<TransferChoices>();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [review, setReview] = useState<TransferReview>();
  const [result, setResult] = useState<TransferResult>();
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState<TransferConfirm>();
  const [busy, setBusy] = useState(false);
  const currentRequest = useRef<AbortController | null>(null);
  const receipt = useRef<TransferReview["receipt"] | null>(null);
  const sending = useRef(false);
  const closeNow = useCallback(() => {
    currentRequest.current?.abort();
    if (receipt.current && !sending.current) void transferRequests.cancel(receipt.current);
    receipt.current = null;
    close.current();
  }, []);
  const staleNow = useCallback(() => {
    if (sending.current) return;
    currentRequest.current?.abort();
    currentRequest.current = null;
    setChoices(undefined);
    setDraft(emptyDraft());
    setReview(undefined);
    setResult(undefined);
    setUncertain(undefined);
    setError(stale);
    setBusy(false);
    if (receipt.current) void transferRequests.cancel(receipt.current);
    receipt.current = null;
  }, []);
  useTopic(organizationId ? topic("org", organizationId) : null, (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.permissionRulesUpdated ||
        frame.type === EventTypes.memberUpdated ||
        frame.type === EventTypes.unitsUpdated ||
        frame.type === EventTypes.agentDeleted ||
        frame.type === EventTypes.agentUpdated)
    )
      staleNow();
  });
  useTopic(selected.kind === "conversation" ? topic("conv", selected.conversationId) : null, (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.aiChatAccessChanged ||
        frame.type === EventTypes.conversationMemberRemoved ||
        frame.type === EventTypes.messageDeleted ||
        frame.type === EventTypes.messageUpdated)
    )
      staleNow();
  });
  const load = useCallback(() => {
    const controller = new AbortController();
    currentRequest.current = controller;
    setError("");
    setBusy(true);
    void transferRequests
      .choices(selected, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setChoices(rows);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(unavailable);
      })
      .finally(() => {
        if (currentRequest.current === controller) {
          currentRequest.current = null;
          setBusy(false);
        }
      });
  }, [selected]);
  useEffect(() => {
    if (!session || session !== current.current) {
      closeNow();
      return;
    }
    const hide = () => {
      if (document.hidden) closeNow();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("offline", closeNow);
    window.addEventListener("pagehide", closeNow);
    load();
    return () => {
      currentRequest.current?.abort();
      currentRequest.current = null;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("offline", closeNow);
      window.removeEventListener("pagehide", closeNow);
    };
  }, [session, closeNow, load]);
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(staleNow, Math.max(0, Date.parse(review.receipt.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [review, staleNow]);
  function edit() {
    if (busy || currentRequest.current) return;
    if (receipt.current) void transferRequests.cancel(receipt.current);
    receipt.current = null;
    setReview(undefined);
  }
  const act = async (operation: "review" | "send" | "status") => {
    if (
      currentRequest.current ||
      document.hidden ||
      !navigator.onLine ||
      !session ||
      current.current !== session
    )
      return;
    const body = postSelection(mode, selected, draft);
    const proof =
      operation === "status"
        ? uncertain
        : body && review
          ? reviewedSelection(body, review, Date.now())
          : null;
    if ((operation === "review" && !body) || (operation !== "review" && !proof)) {
      staleNow();
      return;
    }
    const controller = new AbortController();
    currentRequest.current = controller;
    setBusy(true);
    setError("");
    sending.current = operation !== "review";
    try {
      if (operation === "review" && body) {
        const next = await transferRequests.preview(body, controller.signal);
        if (controller.signal.aborted) return;
        const verified = reviewedSelection(body, next, Date.now());
        if (!verified) {
          staleNow();
          return;
        }
        setDraft((d) => ({ ...d, references: verified.references }));
        // Drop names as well as handles of any omitted links before presenting the decision.
        setChoices((c) => (c ? { ...c, references: next.references } : c));
        receipt.current = next.receipt;
        setReview(next);
      } else if (proof) {
        const sent = await transferRequests[operation === "status" ? "status" : "confirm"](
          proof,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        receipt.current = null;
        setReview(undefined);
        setDraft(emptyDraft());
        setChoices(undefined);
        setUncertain(undefined);
        setResult(sent);
      }
    } catch (reason) {
      if (controller.signal.aborted) return;
      setReview(undefined);
      setChoices(undefined);
      setDraft(emptyDraft());
      receipt.current = null;
      if (isApiError(reason, 409)) {
        setError(stale);
        setUncertain(undefined);
      } else if (isApiError(reason, 404) || isApiError(reason, 403) || isApiError(reason, 401)) {
        setError(unavailable);
        setUncertain(undefined);
      } else if (proof && sending.current) {
        setError("Delivery could not be confirmed. Check status before trying again.");
        setUncertain(proof);
      } else setError("This selection could not be reviewed. Close and try again.");
    } finally {
      if (currentRequest.current === controller) {
        currentRequest.current = null;
        sending.current = false;
        setBusy(false);
      }
    }
  };
  const invite = mode === "invite";
  const title = review
    ? invite
      ? "Review invitation"
      : "Review hand-off"
    : invite
      ? "Invite a colleague"
      : "Hand off to a team bot";
  if (!session || session !== current.current) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeNow();
      }}
    >
      <DialogContent
        className="max-h-[95dvh] sm:max-w-[640px] max-lg:[&>button[aria-label=Close]]:size-11"
        data-testid="transfer-dialog"
      >
        <DialogHeader className="pl-4 sm:pl-6">
          <DialogTitle className="text-xl">{title}</DialogTitle>
          <DialogDescription>
            Only the text and links you approve will be shared. Your current conversation stays private.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <DialogBody>
            <p role="status">{invite ? "Invitation sent." : "Hand-off sent."}</p>
            <Link
              href={transferHref(result)}
              className={buttonVariants({ className: "mt-4 min-h-11" })}
              onClick={closeNow}
            >
              {invite ? "Open new chat" : "View team thread"}
            </Link>
          </DialogBody>
        ) : error ? (
          <DialogBody>
            <p role="alert">{error}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              {error === stale && (
                <Button type="button" className={buttons} onClick={load} disabled={busy}>
                  Review again
                </Button>
              )}
              {uncertain && (
                <Button type="button" className={buttons} disabled={busy} onClick={() => void act("status")}>
                  Check status
                </Button>
              )}
              <Button variant="outline" className={buttons} type="button" onClick={closeNow}>
                Dismiss
              </Button>
            </div>
          </DialogBody>
        ) : review ? (
          <TransferReviewPanel review={review} busy={busy} onEdit={edit} onConfirm={() => void act("send")} />
        ) : choices ? (
          <TransferEditor
            choices={choices}
            mode={mode}
            draft={draft}
            busy={busy}
            update={setDraft}
            review={() => void act("review")}
          />
        ) : (
          <DialogBody>
            <p role="status">Checking who can receive this…</p>
          </DialogBody>
        )}
      </DialogContent>
    </Dialog>
  );
}
