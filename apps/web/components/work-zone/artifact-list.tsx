"use client";

import type { SessionArtifactItem } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { sendTargets } from "@/components/files/send-to-chat-dialog";
import { Button } from "@/components/ui/button";
import { loadOlder, useChannels, useMessages } from "@/lib/chat-queries";
import { dateTimeText } from "@/lib/clock";
import {
  canPostResult,
  type ResultReview,
  type ResultTarget,
  resultRoot,
  type useSessionArtifacts,
} from "@/lib/session-artifacts";
import { ArtifactAccess } from "./artifact-share";

type Props = Omit<ReturnType<typeof useSessionArtifacts>, "publish">;
type Picker = { picking: boolean; pick: (item: SessionArtifactItem | null) => void };
type Trigger = Pick<HTMLButtonElement, "focus"> | null;
const button = "h-auto min-h-11 max-w-full whitespace-normal [overflow-wrap:anywhere]";
function dismiss(hide: () => void, trigger: Trigger) {
  hide();
  trigger?.focus();
}
export function handlePreviewKey(
  event: Pick<KeyboardEvent, "key" | "preventDefault" | "stopPropagation">,
  hide: () => void,
  trigger: Trigger,
) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  dismiss(hide, trigger);
}

function ArtifactRow({
  item,
  view,
  access,
  hide,
  change,
  reviewResult,
  picking,
  pick,
}: Omit<Props, "refresh"> & { item: SessionArtifactItem } & Picker) {
  const name = useId();
  const panel = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const shown = view.preview?.item === item ? view.preview : undefined;
  useLayoutEffect(() => {
    if (shown) closer.current?.focus();
  }, [shown]);
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 rounded-lg border p-3 text-sm [overflow-wrap:anywhere]">
      <h4 id={name} className="font-medium">
        <bdi>{item.filename}</bdi>
      </h4>
      <p className="text-muted-foreground">
        {item.sizeBytes} {item.sizeBytes === 1 ? "byte" : "bytes"} · Expires{" "}
        <time dateTime={item.expiresAt}>{dateTimeText(new Date(item.expiresAt))}</time>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          ref={trigger}
          className={button}
          variant="outline"
          disabled={!!view.busy}
          aria-describedby={name}
          aria-expanded={!!shown}
          aria-controls={shown ? panel : undefined}
          onClick={() => (shown ? dismiss(hide, trigger.current) : void access(item, "preview"))}
        >
          Preview
        </Button>
        {item.canDownload ? (
          <Button
            className={button}
            variant="outline"
            disabled={!!view.busy}
            aria-describedby={name}
            onClick={() => void access(item, "download")}
          >
            Download
          </Button>
        ) : null}
      </div>
      {!item.canDownload ? (
        <p className="text-muted-foreground">Preview only. Download requires separate permission.</p>
      ) : null}
      {shown ? (
        <section
          id={panel}
          aria-labelledby={name}
          className="grid min-w-0 gap-2"
          onKeyDown={(event) => handlePreviewKey(event, hide, trigger.current)}
        >
          <Button
            ref={closer}
            className={button}
            variant="outline"
            onClick={() => dismiss(hide, trigger.current)}
          >
            Close preview
          </Button>
          <pre
            className="max-h-72 min-w-0 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-sm [overflow-wrap:anywhere]"
            dir="auto"
          >
            {shown.text}
          </pre>
        </section>
      ) : null}
      {item.resultPosted ? <p className="text-muted-foreground">Result posted</p> : null}
      {item.canShare && item.resultPosted === false ? (
        <PostResult
          item={item}
          pending={!!view.busy}
          review={reviewResult}
          active={view.review}
          picking={picking}
          pick={pick}
        />
      ) : null}
      <ArtifactAccess item={item} participants={view.participants} pending={!!view.busy} change={change} />
    </li>
  );
}

export function ArtifactList({ view, refresh, ...actions }: Props) {
  const [picker, pick] = useState<SessionArtifactItem | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const items =
    view.status === "ready" ? view.items.filter((item) => Date.parse(item.expiresAt) > Date.now()) : [];
  useLayoutEffect(() => {
    if (picker && !items.includes(picker)) pick(null);
  }, [items, picker]);
  // An invalidation removes the active button too. Keep keyboard users in the
  // panel unless they have moved on to another control.
  useLayoutEffect(() => {
    if (lastFocus.current && !lastFocus.current.isConnected && document.activeElement === document.body)
      heading.current?.focus();
  });
  const message =
    view.status === "loading"
      ? "Loading files…"
      : view.status === "unavailable"
        ? "File access is unavailable. Check your session permissions."
        : view.status === "failed"
          ? "Couldn’t load Session files. Try again."
          : view.policy?.mode === "disabled"
            ? "File storage is disabled for this workspace."
            : view.policy?.mode === "unavailable"
              ? "File storage is unavailable."
              : items.length
                ? ""
                : "No files shared yet.";
  return (
    <section
      aria-label="Session files"
      className="grid min-w-0 gap-3"
      onFocusCapture={(event) => {
        lastFocus.current = event.target;
      }}
      onBlurCapture={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          lastFocus.current = null;
      }}
    >
      <h3
        ref={heading}
        tabIndex={-1}
        className="rounded-sm font-medium focus-visible:ring-2 focus-visible:ring-ring"
      >
        Session files
      </h3>
      <p role="status" className="text-muted-foreground empty:hidden">
        {view.busy ?? view.notice ?? message}
      </p>
      {view.status === "failed" || view.status === "unavailable" ? (
        <Button onClick={() => void refresh()} variant="outline" className={button}>
          Retry
        </Button>
      ) : null}
      {items.length ? (
        <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
          {items.map((item) => (
            <ArtifactRow
              key={`${item.artifactId}:${item.version}`}
              item={item}
              view={view}
              {...actions}
              picking={picker === item}
              pick={pick}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

type Review = Props["reviewResult"];

function PostResult({
  item,
  pending,
  review,
  active,
  picking,
  pick,
}: {
  item: SessionArtifactItem;
  pending: boolean;
  review: Review;
  active?: ResultReview;
} & Picker) {
  const stage = active?.item === item ? active : picking ? "channel" : null;
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => {
    if (stage && stage !== "channel") stage.cancel();
    pick(null);
    trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (stage) panel.current?.focus();
  }, [stage]);
  const choose = (target: ResultTarget) => {
    pick(null);
    if (!review(item, target)) close();
  };
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          className={button}
          disabled={pending}
          aria-expanded={!!stage}
          onClick={(e) => {
            trigger.current = e.currentTarget;
            if (stage) close();
            else {
              active?.cancel();
              pick(item);
            }
          }}
        >
          Post result
        </Button>
        {item.aiOrigin ? (
          <Button
            type="button"
            variant="outline"
            className={button}
            disabled={pending}
            onClick={(e) => {
              trigger.current = e.currentTarget;
              choose({ kind: "ai_origin" });
            }}
          >
            Return to original AI chat
          </Button>
        ) : null}
      </div>
      {stage && (stage === "channel" || stage.item === item) ? (
        <div
          ref={panel}
          role="group"
          aria-label="Post a result"
          className="grid min-w-0 gap-3 rounded-md border p-3"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !pending) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        >
          {stage === "channel" ? (
            <ResultPicker pending={pending} choose={choose} />
          ) : (
            <ResultConfirmation
              review={stage}
              pending={pending}
              onConfirm={() => {
                void stage.confirm();
                close();
              }}
            />
          )}
          <Button type="button" variant="outline" disabled={pending} className={button} onClick={close}>
            Cancel
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ResultConfirmation({
  review,
  pending,
  onConfirm,
}: {
  review: ResultReview;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <>
      <p>
        Post <bdi className="font-medium">{review.item.filename}</bdi> (version {review.item.version}) to{" "}
        <bdi className="font-medium">{review.destination}</bdi>?
      </p>
      <p className="text-muted-foreground">
        Existing file permissions still apply. This posts a card and does not start an AI response.
      </p>
      <Button type="button" className={button} disabled={pending} onClick={onConfirm}>
        Confirm post
      </Button>
    </>
  );
}

function ResultPicker({ pending, choose }: { pending: boolean; choose: (target: ResultTarget) => void }) {
  const channels = useChannels();
  const [id, setId] = useState("");
  const [rootId, setRootId] = useState("");
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const qc = useQueryClient();
  const choices =
    channels.isSuccess && !channels.isFetching ? channels.data.channels.filter(canPostResult) : [];
  const targets = sendTargets({ channels: choices }, "");
  const channel = choices.find((row) => row.id === id);
  const messages = useMessages(channel?.id ?? "", !!channel);
  const roots =
    channel && messages.isSuccess && !messages.isFetching
      ? messages.data.messages.filter((m) => resultRoot(channel, m))
      : [];
  const root = roots.find((m) => m.id === rootId);
  const field = "h-11 w-full min-w-0 rounded-md border bg-background px-2";
  return (
    <>
      <label className="grid min-w-0 gap-1">
        Channel
        <select
          className={field}
          disabled={pending || !targets.length}
          value={id}
          onChange={(e) => {
            setId(e.target.value);
            setRootId("");
            setFailed(false);
          }}
        >
          <option value="">Choose a channel</option>
          {targets.map((target) => (
            <option key={target.conversationId} value={target.conversationId}>
              #{target.title}
            </option>
          ))}
        </select>
      </label>
      {!targets.length ? (
        <p role="status">
          {channels.isFetching ? "Checking channels…" : "No channels are available for posting."}
        </p>
      ) : null}
      {channel ? (
        <label className="grid min-w-0 gap-1">
          Thread (optional)
          <select
            className={field}
            disabled={pending || loading}
            value={rootId}
            onChange={(e) => setRootId(e.target.value)}
          >
            <option value="">Post in the channel</option>
            {roots.map((message) => (
              <option key={message.id} value={message.id}>
                {message.body.trim().slice(0, 72) || "Message"} · {dateTimeText(new Date(message.createdAt))}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {channel && messages.data?.nextBefore ? (
        <Button
          type="button"
          variant="outline"
          disabled={loading || pending}
          className={button}
          onClick={() => {
            setLoading(true);
            setFailed(false);
            void loadOlder(qc, channel.id)
              .catch(() => setFailed(true))
              .finally(() => setLoading(false));
          }}
        >
          Load earlier messages
        </Button>
      ) : null}
      {channel && (messages.isError || failed) ? (
        <p role="alert">Couldn’t load threads. Reopen the picker to try again.</p>
      ) : null}
      <Button
        className={button}
        type="button"
        disabled={pending || !channel || (!!rootId && !root)}
        onClick={() => {
          if (channel && (!rootId || root)) choose({ kind: "channel", channel, ...(root ? { root } : {}) });
        }}
      >
        Review destination
      </Button>
    </>
  );
}
