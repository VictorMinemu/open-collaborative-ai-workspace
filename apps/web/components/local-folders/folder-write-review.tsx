"use client";

import {
  type ApprovalDetail,
  EventTypes,
  type FolderWriteDetail,
  FolderWriteReview as Review,
  type ToolCallApprovalView,
  topic,
} from "@ocw/contracts";
import { FileCheck2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api, isApiError } from "@/lib/api";
import { useTopic } from "@/lib/realtime";

import { folderDigest } from "./file-digest";

type Subject = {
  approvalId: string;
  actionHash: string;
  folder: FolderWriteDetail;
  bot: string;
  owner: string;
  ownerId: string;
  expiresAt: string;
};
export function folderReviewAllowed(subject: Subject | null, viewer: string | null, status: string) {
  return (
    !!subject &&
    subject.ownerId === viewer &&
    status === "pending" &&
    Date.parse(subject.expiresAt) > Date.now()
  );
}
export async function verifiedFolderReview(subject: Subject, raw: unknown) {
  const checked = Review.safeParse(raw);
  if (!checked.success) return false;
  const review = checked.data;
  const { folder } = subject;
  const { call } = folder;
  if (
    review.approvalId !== subject.approvalId ||
    review.actionHash !== subject.actionHash ||
    review.folderId !== call.folderId ||
    review.path !== call.path ||
    review.revision !== folder.revision ||
    !folderReviewAllowed(subject, subject.ownerId, "pending") ||
    (await folderDigest(call.text)) !== folder.sha256
  )
    return false;
  if (call.before.kind === "absent") return review.before.kind === "absent";
  return (
    review.before.kind === "existing" &&
    call.before.sha256 === review.before.sha256 &&
    (await folderDigest(review.before.text)) === call.before.sha256
  );
}

function FileText({ label, text, sha256 }: { label: string; text: string; sha256: string }) {
  return (
    <section className="grid min-w-0 content-start gap-2">
      <h4 className="font-medium text-sm">
        {label} · {new TextEncoder().encode(text).byteLength} bytes
      </h4>
      <p className="break-all font-mono text-[13px] leading-[18px]">SHA-256 {sha256}</p>
      <div
        role="region"
        aria-label={label}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the full comparison.
        tabIndex={0}
        dir="auto"
        className="scrollbar-thin max-h-80 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-[13px] leading-5 outline-offset-2 focus-visible:outline-ring"
      >
        <pre>{text}</pre>
      </div>
    </section>
  );
}
export function FolderComparison({ subject, review }: { subject: Subject; review: Review }) {
  const { bot, owner, folder } = subject;
  return (
    <div className="grid min-w-0 gap-4 text-sm" data-testid="folder-write-comparison">
      <div className="grid gap-1">
        <h3 className="wrap-anywhere font-semibold text-lg leading-6">
          {review.before.kind === "absent" ? "Create" : "Edit"} {review.path}
        </h3>
        <p className="wrap-anywhere">
          {bot} for {owner} · {folder.alias} on {folder.deviceName}
        </p>
        <p className="text-[13px] text-muted-foreground">
          Revision {folder.revision} · Your approval covers only this change.
        </p>
      </div>
      <div className="@container">
        <div className="grid min-w-0 gap-4 @2xl:grid-cols-2">
          {review.before.kind === "existing" ? (
            <FileText label="Original" text={review.before.text} sha256={review.before.sha256} />
          ) : (
            <p>No file exists at this location.</p>
          )}
          <FileText label="Proposed" text={folder.call.text} sha256={folder.sha256} />
        </div>
      </div>
    </div>
  );
}

const changed = "This file changed. Read it again before proposing an edit.";
const inactive = "This folder review is no longer available.";
const offline = "Reconnect the original computer and try again.";
type Display =
  | { state: "loading" | "changed" | "unavailable" | "offline" }
  | { state: "verified"; review: Review; until: number };
export function FolderWriteReview({
  subject,
  onReady,
}: {
  subject: Subject;
  onReady: (key: string | null) => void;
}) {
  const [display, setDisplay] = useState<Display | null>(null);
  const request = useRef<AbortController | null>(null);
  const key = proofKey(subject);
  const revoke = () => {
    request.current?.abort();
    setDisplay({ state: "unavailable" });
    onReady(null);
  };
  useTopic(
    topic("user", subject.ownerId),
    (frame) => {
      if (frame.op !== "ev") return;
      const data = frame.data as { id?: unknown; folderId?: unknown } | null;
      if (
        (frame.type === EventTypes.localFolderUpdated && data?.folderId === subject.folder.call.folderId) ||
        (frame.type === EventTypes.approvalRequestUpdated && data?.id === subject.approvalId)
      )
        revoke();
    },
    undefined,
    revoke,
  );
  const deadline = display?.state === "verified" ? display.until : Date.parse(subject.expiresAt);
  useEffect(() => {
    const timer = window.setTimeout(
      () => {
        request.current?.abort();
        setDisplay({ state: "unavailable" });
        onReady(null);
      },
      Math.max(0, deadline - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [deadline, onReady]);
  useEffect(
    () => () => {
      request.current?.abort();
      onReady(null);
    },
    [onReady],
  );
  const read = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    onReady(null);
    setDisplay({ state: "loading" });
    try {
      const review = await api.post("/api/v1/local-folders/review", {
        schema: Review,
        body: { approvalId: subject.approvalId, actionHash: subject.actionHash },
        signal,
      });
      const verified = await verifiedFolderReview(subject, review);
      if (signal.aborted) return;
      if (!verified) {
        setDisplay({ state: "changed" });
        return;
      }
      setDisplay({
        state: "verified",
        review,
        until: Math.min(Date.now() + 14 * 60_000, Date.parse(subject.expiresAt)),
      });
      onReady(key);
    } catch (error) {
      if (!signal.aborted)
        setDisplay({
          state: isApiError(error, 409) ? "changed" : isApiError(error, 404) ? "unavailable" : "offline",
        });
    }
  };
  if (display?.state === "unavailable") return <p role="alert">{inactive}</p>;
  if (display?.state === "verified") return <FolderComparison subject={subject} review={display.review} />;
  const loading = display?.state === "loading";
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      <h3 className="wrap-anywhere font-semibold text-lg leading-6">
        {subject.bot} wants to {subject.folder.call.before.kind === "absent" ? "create" : "edit"}{" "}
        <bdi>{subject.folder.call.path}</bdi>
      </h3>
      <p className="wrap-anywhere">
        {subject.folder.alias} on {subject.folder.deviceName} · Requested by {subject.owner}
      </p>
      <p>
        Check the original on your computer and compare it with the proposed text. Only you can review the
        original.
      </p>
      {display?.state === "changed" ? <p role="alert">{changed}</p> : null}
      {display?.state === "offline" ? <p role="alert">{offline}</p> : null}
      {loading ? <p role="status">Checking the original…</p> : null}
      <Button
        className="min-h-11 justify-self-start"
        variant="outline"
        onClick={() => void read()}
        disabled={loading}
      >
        <FileCheck2 /> {display ? "Check again" : "Review file"}
      </Button>
    </section>
  );
}
function proofKey(s: Subject) {
  return [
    s.ownerId,
    s.approvalId,
    s.actionHash,
    s.folder.revision,
    s.folder.call.folderId,
    s.folder.sha256,
  ].join("/");
}
/** The comparison and its local readiness flag have the same lifetime. The
 * decision still has to pass the live owner, grant, turn and digest checks. */
export function useFolderReview(
  detail: ApprovalDetail | null | undefined,
  view: ToolCallApprovalView | null,
  meId: string | null,
  visible = true,
) {
  const [proof, setProof] = useState<string | null>(null);
  const required = view?.tool === "ocw_local_folder" || view?.source.kind === "local_folder";
  const subject =
    required && view?.folder && detail?.viewerCan.includes("decide") && !view.tainted && visible
      ? {
          approvalId: detail.id,
          actionHash: detail.actionHash,
          folder: view.folder,
          bot: view.agent.displayName,
          owner: view.requestedFor.displayName,
          ownerId: view.requestedFor.id,
          expiresAt: detail.expiresAt,
        }
      : null;
  const allowed = subject && folderReviewAllowed(subject, meId, detail?.status ?? "");
  const key = subject && allowed ? proofKey(subject) : null;
  const blocked = required && (!key || key !== proof);
  const content = required ? (
    subject && key ? (
      <FolderWriteReview key={key} subject={subject} onReady={setProof} />
    ) : (
      <p>{inactive}</p>
    )
  ) : null;
  return { required, blocked, content };
}
