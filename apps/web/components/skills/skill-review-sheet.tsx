"use client";

import {
  type GrowthImprovement,
  revealInvisible,
  type SkillDiffView,
  type SkillFinding,
  type SkillReviewView,
} from "@ocw/contracts";
import { Check, CircleCheck, CircleX, Info, RefreshCw, X } from "lucide-react";
import dynamic from "next/dynamic";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { cn, relativeTime } from "@/lib/utils";
import { FindingsList } from "./findings-list";
import { GrowthReport, PublicationComparison } from "./growth-review";
import {
  isScriptPath,
  ReviewFileList,
  type ReviewFileText,
  type ReviewFocus,
  reviewFileOrder,
  skillFileSize,
} from "./review-file-list";

export type { ReviewFileText } from "./review-file-list";

/**
 * 07.27 (D-27; UI-SPEC § 6.3, U-16, CD-11): the sheet a reviewer reads a skill version in before it is published to a
 * team, the company or a project, or made stable there. Presentational: the caller (plan 35) loads the review, the
 * diff and each file's text, and sends the decision with the review's `manifestSha`; this sheet shows what it is
 * given and calls back. It decides nothing.
 *
 * Order: the self-review strip, the scan's findings (blocking first, "{path}, line {n}: {sentence}", never the matched
 * text), the allowed tools, the changes against the scope's stable version (or "New in {target}"), and every file as
 * source with scripts first. When the version has scripts, Approve stays `aria-disabled` until "I read the scripts" is
 * ticked (the checkbox is the act, U-16; no second dialog). Reject asks for a 3–280 character reason the author reads.
 *
 * The diff is the 07.2 `MemoryDiff` (lazy, like the memory proposal view) with a file list of its own; plan 22's
 * `VersionDiff` is a same-wave name this plan does not import.
 */

const MemoryDiff = dynamic(() => import("@/components/memory/memory-diff"), {
  ssr: false,
  loading: () => <DiffSkeleton />,
});

function DiffSkeleton() {
  return (
    <div aria-busy className="grid gap-2 p-4">
      {["w-3/4", "w-1/2", "w-5/6", "w-2/3"].map((w) => (
        <Skeleton key={w} className={cn("h-3.5 motion-reduce:animate-none", w)} />
      ))}
    </div>
  );
}

/** Every act below 1024 px is 44 px tall (UI-SPEC Accessibility "Touch"). */
const TOUCH = "max-lg:h-11";
const REASON_MIN = 3;
const REASON_MAX = 280;
const COUNTER_FROM = 240;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const dateFmt = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

/** A decision the caller met while acting (a 409 or the review's own end); the sheet turns read-only. */
export type SkillReviewOutcome =
  | { kind: "already"; by: string }
  | { kind: "expired" }
  | { kind: "withdrawn" }
  | null;

export interface SkillReviewSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  review: SkillReviewView | null;
  state: "loading" | "error" | "ready";
  /** The decision in flight. */
  busy: "approve" | "reject" | null;
  outcome: SkillReviewOutcome;
  /**
   * File bodies by path, read through the files route by the caller (`SkillReviewView` carries none). Rows ask for
   * theirs through `onLoadFile` when they open.
   */
  fileTexts?: Readonly<Record<string, ReviewFileText>>;
  onLoadFile?: (path: string) => void;
  /** The diff from `details.changes.base` to this version (`GET /skills/:id/diff`); null while it loads. */
  diff?: SkillDiffView | null;
  /** The clock for the caption ("2 hours ago", "expires in 14 days"). */
  now?: number;
  onApprove: (p: { readScripts: boolean }) => void;
  /** The trimmed reason (3–280 characters). */
  onReject: (reason: string) => void;
  onRetry: () => void;
}

/** Where the version goes: "Sales", "the company", or the project's name. */
function targetName(review: SkillReviewView): string {
  return review.target.kind === "org" ? "the company" : (review.target.name ?? "this team");
}

/** "expires in 14 days" / "expires in 1 day"; within a day "expires in 5 h" (at least 1 h). */
function expiresIn(iso: string, now: number): string {
  const left = new Date(iso).getTime() - now;
  if (left <= DAY) return `expires in ${Math.max(1, Math.round(left / HOUR))} h`;
  const days = Math.max(1, Math.floor(left / DAY));
  return `expires in ${days} ${days === 1 ? "day" : "days"}`;
}

/** The header caption: "To publish to Sales · asked by Ana García 2 hours ago · expires in 14 days". */
export function reviewCaption(review: SkillReviewView, now: number): string {
  const what =
    review.kind === "promote"
      ? `To make it stable in ${targetName(review)}`
      : `To publish to ${targetName(review)}`;
  const parts = [what, `asked by ${review.requestedBy.name} ${relativeTime(review.createdAt, now)}`];
  if (review.status === "pending") parts.push(expiresIn(review.expiresAt, now));
  return parts.join(" · ");
}

/** The sentence of an outcome, or of a review that ended by itself. */
function outcomeSentence(review: SkillReviewView, outcome: SkillReviewOutcome): string | null {
  if (outcome?.kind === "already") return `Already decided by ${outcome.by}.`;
  if (outcome?.kind === "expired" || review.status === "expired") return "This review expired.";
  if (outcome?.kind === "withdrawn" || review.status === "withdrawn") return "This request was withdrawn.";
  return null;
}

function SectionLabel({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h3 id={id} className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide">
      {children}
    </h3>
  );
}

export function SkillReviewSheet(props: SkillReviewSheetProps) {
  const { open, onOpenChange, review, state, onRetry } = props;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        // The Reject dialog opened from inside the sheet is nested (no backdrop of its own): dim the sheet too.
        className="w-full max-w-full after:pointer-events-none after:absolute after:inset-0 after:bg-black/40 after:opacity-0 after:transition-opacity after:duration-200 data-nested-dialog-open:after:opacity-100 sm:w-[44rem]"
        data-testid="skill-review-sheet"
      >
        {state === "ready" && review ? (
          review.growthSuggestionId && review.status === "pending" ? (
            <PublicationComparison
              key={review.id}
              id={review.growthSuggestionId}
              skillId={review.skillId}
              reviewId={review.id}
              manifest={review.manifestSha}
            >
              {(comparison) => <Review {...props} review={review} comparison={comparison} />}
            </PublicationComparison>
          ) : (
            <Review key={review.id} {...props} review={review} />
          )
        ) : state === "error" ? (
          <div className="grid justify-items-start gap-3 px-5 py-6 pr-14">
            <SheetTitle>Review</SheetTitle>
            <p className="text-muted-foreground text-sm" role="alert">
              Couldn't load this review.
            </p>
            <Button variant="outline" className={TOUCH} onClick={onRetry} data-testid="skill-review-retry">
              <RefreshCw aria-hidden /> Try again
            </Button>
          </div>
        ) : (
          <div className="grid gap-4 px-5 py-6 pr-14" aria-busy="true">
            <SheetTitle className="sr-only">Loading the review</SheetTitle>
            <Skeleton className="h-7 w-64" />
            <Skeleton className="h-4 w-80 max-w-full" />
            <Skeleton className="h-16 rounded-xl" />
            <Skeleton className="h-40 rounded-xl" />
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function Review({
  review,
  comparison,
  busy,
  outcome,
  fileTexts = {},
  onLoadFile,
  diff = null,
  now: nowProp,
  onApprove,
  onReject,
}: SkillReviewSheetProps & { review: SkillReviewView; comparison?: GrowthImprovement }) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const details = review.details ?? null;
  const files = details?.files ?? [];
  const hasScripts = details?.hasScripts ?? false;
  const now = nowProp ?? Date.now();
  // Scripts open from the start: they are what the checkbox asks the reviewer to read (UI-SPEC § 6.3 wireframe).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(files.filter((f) => f.kind === "text" && isScriptPath(f.path)).map((f) => f.path)),
  );
  const [focus, setFocus] = useState<ReviewFocus | null>(null);
  const [readScripts, setReadScripts] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  // The reason lives here, so closing the dialog by mistake never loses it.
  const [reason, setReason] = useState("");
  const nonce = useRef(0);

  const ended = outcomeSentence(review, outcome);
  const decidable = review.status === "pending" && review.mayDecide && outcome === null;

  // Ask the caller for each open file's body once (Try again asks again through the row).
  const requested = useRef(new Set<string>());
  useEffect(() => {
    if (!onLoadFile) return;
    for (const path of expanded) {
      if (fileTexts[path] || requested.current.has(path)) continue;
      requested.current.add(path);
      onLoadFile(path);
    }
  }, [expanded, fileTexts, onLoadFile]);

  const toggle = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const goTo = (finding: SkillFinding) => {
    if (!finding.line) return;
    setExpanded((prev) => (prev.has(finding.path) ? prev : new Set([...prev, finding.path])));
    nonce.current += 1;
    setFocus({ path: finding.path, line: finding.line, nonce: nonce.current });
  };

  return (
    <>
      {/* ---- header */}
      <div className="border-b px-5 py-4 pr-14">
        <SheetTitle className="break-words text-lg leading-snug tracking-tight">
          Review “{review.title}” {review.version.version}
        </SheetTitle>
        <SheetDescription className="mt-0.5 text-xs">{reviewCaption(review, now)}</SheetDescription>
      </div>

      {/* ---- body */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-6 px-5 py-5">
          {review.selfReview ? (
            <p
              data-testid="skill-review-self"
              className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-[13px] leading-5"
            >
              <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              You're reviewing your own skill. It's recorded as self-reviewed.
            </p>
          ) : null}

          {comparison && <GrowthReport report={comparison} review />}
          {details ? (
            <>
              <section className="grid gap-2.5" aria-labelledby={`${ids}-scan`}>
                <SectionLabel id={`${ids}-scan`}>Scan</SectionLabel>
                <FindingsList findings={details.findings} onGoTo={goTo} />
              </section>

              <section className="grid gap-2" aria-labelledby={`${ids}-tools`}>
                <SectionLabel id={`${ids}-tools`}>Allowed tools</SectionLabel>
                {details.allowedTools.length > 0 ? (
                  <ul aria-label="Allowed tools" className="flex flex-wrap gap-1.5">
                    {details.allowedTools.map((tool) => (
                      <li key={tool}>
                        <Badge variant="outline" className="font-mono text-[12px] text-foreground">
                          {tool}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[13px]">Not set. The skill keeps the turn's tools.</p>
                )}
                <p className="text-muted-foreground text-xs">
                  A skill can only narrow the tools of a turn, never add any.
                </p>
              </section>

              <ReviewChanges
                review={review}
                base={details.changes.base}
                counts={details.changes}
                fileCount={files.length}
                diff={diff}
                headingId={`${ids}-changes`}
              />

              <section className="grid gap-2" aria-labelledby={`${ids}-files`}>
                <h3
                  id={`${ids}-files`}
                  className="font-semibold text-[11.5px] text-muted-foreground tracking-wide"
                >
                  <span className="uppercase">Files</span>
                  <span className="font-normal"> · scripts first</span>
                </h3>
                <ReviewFileList
                  files={files}
                  findings={details.findings}
                  texts={fileTexts}
                  expanded={expanded}
                  focus={focus}
                  onToggle={toggle}
                  onRetry={(path) => onLoadFile?.(path)}
                />
              </section>
            </>
          ) : null}
        </div>
      </div>

      {ended ? (
        <p
          role="alert"
          className="border-t bg-warning/8 px-5 py-2.5 font-medium text-[13px]"
          data-testid="skill-review-ended"
        >
          {ended}
        </p>
      ) : null}

      {/* ---- footer */}
      {review.decision ? (
        <DecisionLine decision={review.decision} />
      ) : decidable ? (
        <ReviewFooter
          hasScripts={hasScripts}
          readScripts={readScripts}
          onReadScripts={setReadScripts}
          busy={busy}
          onApprove={onApprove}
          onRejectOpen={() => setRejectOpen(true)}
        />
      ) : null}
      {decidable ? (
        <RejectReviewDialog
          open={rejectOpen}
          onOpenChange={setRejectOpen}
          version={review.version.version}
          authorName={review.requestedBy.name}
          reason={reason}
          onReason={setReason}
          busy={busy === "reject"}
          onConfirm={onReject}
        />
      ) : null}
    </>
  );
}

/** "Changes from 1.2.0 (stable)": the changed files and the chosen file's diff; a first publish reads "New in …". */
function ReviewChanges({
  review,
  base,
  counts,
  fileCount,
  diff,
  headingId,
}: {
  review: SkillReviewView;
  base: { seq: number; version: string } | null;
  counts: { added: number; changed: number; removed: number };
  fileCount: number;
  diff: SkillDiffView | null;
  headingId: string;
}) {
  const ordered = diff ? reviewFileOrder(diff.files) : [];
  const [chosen, setChosen] = useState<string | null>(null);
  if (!base) {
    return (
      <section className="grid gap-1" aria-labelledby={headingId}>
        <SectionLabel id={headingId}>{`New in ${targetName(review)}`}</SectionLabel>
        <p className="text-[13px] text-muted-foreground">
          {fileCount} {fileCount === 1 ? "file" : "files"}
        </p>
      </section>
    );
  }
  const changed = counts.added + counts.changed + counts.removed;
  const current = ordered.find((f) => f.path === chosen) ?? ordered[0] ?? null;
  return (
    <section className="grid gap-2" aria-labelledby={headingId}>
      <SectionLabel id={headingId}>{`Changes from ${base.version} (stable)`}</SectionLabel>
      <p className="text-[13px] text-muted-foreground">
        {changed} {changed === 1 ? "file changed" : "files changed"}
      </p>
      {diff === null ? (
        <DiffSkeleton />
      ) : ordered.length > 0 ? (
        <>
          <ul aria-label="Changed files" className="flex flex-wrap gap-1.5">
            {ordered.map((f) => {
              const letter = f.status === "added" ? "A" : f.status === "removed" ? "D" : "M";
              const selected = current?.path === f.path;
              return (
                <li key={f.path}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setChosen(f.path)}
                    className={cn(
                      "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 font-mono text-[12px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:h-11",
                      selected && "border-primary/50 bg-accent",
                    )}
                  >
                    <span aria-hidden className="font-semibold text-muted-foreground">
                      {letter}
                    </span>
                    <span className="sr-only">{`${f.status}: `}</span>
                    <span className="truncate">{f.path}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {current ? (
            current.kind === "binary" ? (
              <p className="rounded-lg border px-3 py-2.5 text-[13px] text-muted-foreground">
                Binary file ·{" "}
                {current.bytesBefore !== undefined ? skillFileSize(current.bytesBefore) : "none"} →{" "}
                {current.bytesAfter !== undefined ? skillFileSize(current.bytesAfter) : "none"}
              </p>
            ) : (
              <div className="min-w-0 overflow-hidden rounded-lg border">
                <MemoryDiff
                  key={current.path}
                  before={{ label: diff.from.version, doc: current.before ?? "" }}
                  after={{ label: diff.to.version, doc: current.after ?? "" }}
                  label={`Changes in ${current.path} from ${diff.from.version} to ${diff.to.version}`}
                  layout="unified"
                />
              </div>
            )
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/**
 * The decided review's footer: who decided and when, and a rejection's reason (text the author reads too) with every
 * invisible character revealed as a chip.
 */
function DecisionLine({ decision }: { decision: NonNullable<SkillReviewView["decision"]> }) {
  const approved = decision.outcome === "approve";
  const Icon = approved ? CircleCheck : CircleX;
  const date = dateFmt.format(new Date(decision.at));
  return (
    <div className="grid gap-1.5 border-t bg-muted/30 px-5 py-3" data-testid="skill-review-decision">
      <p className="flex items-center gap-1.5 font-medium text-sm">
        <Icon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            approved ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground",
          )}
        />
        {approved
          ? `Approved by ${decision.by.name} · ${date}${decision.selfReviewed ? " · self-reviewed" : ""}`
          : `Rejected by ${decision.by.name} · ${date}`}
      </p>
      {!approved && decision.reason ? (
        <UntrustedText
          text={revealInvisible(decision.reason)}
          className="text-[13px] text-muted-foreground"
        />
      ) : null}
    </div>
  );
}

/**
 * The sticky footer: "I read the scripts" (only when the version has scripts, unchecked by default), Approve and
 * Reject…. Below 640 px it stacks: the checkbox row, Approve full width, then Reject; from 640 the checkbox sits at
 * the start and Reject… · Approve at the end.
 */
export function ReviewFooter({
  hasScripts,
  readScripts,
  onReadScripts,
  busy,
  onApprove,
  onRejectOpen,
}: {
  hasScripts: boolean;
  readScripts: boolean;
  onReadScripts: (checked: boolean) => void;
  busy: "approve" | "reject" | null;
  onApprove: (p: { readScripts: boolean }) => void;
  onRejectOpen: () => void;
}) {
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const reasonId = `${ids}-approve-reason`;
  const needsTick = hasScripts && !readScripts;
  const held = needsTick || busy !== null;
  return (
    <div className="grid gap-2 border-t bg-muted/30 px-5 py-3" data-testid="skill-review-footer">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        {hasScripts ? (
          <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[13px] max-lg:min-h-11 sm:mr-auto">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={readScripts}
              disabled={busy !== null}
              onChange={(e) => onReadScripts(e.target.checked)}
              data-testid="skill-review-read-scripts"
            />
            I read the scripts
          </label>
        ) : null}
        <Button
          aria-disabled={held}
          aria-describedby={needsTick ? reasonId : undefined}
          className={cn(
            TOUCH,
            "max-sm:w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-50 sm:order-3",
            !hasScripts && "sm:ml-auto",
          )}
          onClick={() => {
            if (!held) onApprove({ readScripts: hasScripts && readScripts });
          }}
          data-testid="skill-review-approve"
        >
          {busy === "approve" ? <Spinner /> : <Check aria-hidden />}
          {busy === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button
          variant="outline"
          className={cn(TOUCH, "max-sm:w-full sm:order-2")}
          disabled={busy !== null}
          onClick={onRejectOpen}
          data-testid="skill-review-reject"
        >
          <X aria-hidden /> Reject…
        </Button>
      </div>
      {needsTick ? (
        <p id={reasonId} className="text-muted-foreground text-xs sm:text-right">
          Read the scripts, then tick the box.
        </p>
      ) : null}
    </div>
  );
}

/**
 * "Reject {version}?": a required reason of 3–280 characters (the counter shows from 240) the author reads as plain
 * text. The reason is the caller's state, so closing the dialog keeps what was typed.
 */
export function RejectReviewDialog({
  open,
  onOpenChange,
  version,
  authorName,
  reason,
  onReason,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  version: string;
  authorName: string;
  reason: string;
  onReason: (reason: string) => void;
  busy: boolean;
  /** The trimmed reason. */
  onConfirm: (reason: string) => void;
}) {
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const trimmed = reason.trim();
  const valid = trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX;
  const fieldId = "skill-review-reject-reason";
  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent data-testid="skill-review-reject-dialog" initialFocus={fieldRef}>
        <DialogHeader>
          <DialogTitle>Reject {version}?</DialogTitle>
          <DialogDescription>{authorName} gets your reason.</DialogDescription>
        </DialogHeader>
        <FormField id={fieldId} label="Reason">
          <Textarea
            ref={fieldRef}
            id={fieldId}
            value={reason}
            maxLength={REASON_MAX}
            rows={3}
            required
            className="min-h-20 max-lg:text-base"
            aria-describedby={reason.length >= COUNTER_FROM ? `${fieldId}-count` : undefined}
            disabled={busy}
            onChange={(e) => onReason(e.target.value)}
            data-testid="skill-review-reject-reason"
          />
          {reason.length >= COUNTER_FROM ? (
            <p
              id={`${fieldId}-count`}
              className="justify-self-end text-muted-foreground text-xs tabular-nums"
            >
              {reason.length}/{REASON_MAX}
            </p>
          ) : null}
        </FormField>
        <DialogFooter>
          <Button variant="outline" className={TOUCH} disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            className={TOUCH}
            disabled={busy || !valid}
            onClick={() => {
              if (valid && !busy) onConfirm(trimmed);
            }}
            data-testid="skill-review-reject-confirm"
          >
            {busy ? <Spinner /> : null}
            {busy ? "Rejecting…" : "Reject"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
