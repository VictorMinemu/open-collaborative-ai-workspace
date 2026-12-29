"use client";
import { Id, MessagingInbox, type MessagingThread } from "@ocw/contracts";
import { ChevronRight, Hand, Inbox, MessageSquareLock, ShieldAlert } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { actionClass, Failure, Loading, MessagingGate, root, rowClass, usePrivateQuery } from "./private";
import { ThreadPanel, threadLabel } from "./thread";

export function requestedThread(input: string | null) {
  const parsed = Id.safeParse(input);
  return parsed.success ? parsed.data : null;
}
export function InboxEmpty({ dispatcher }: { dispatcher: boolean }) {
  return (
    <div
      className="grid justify-items-center gap-2 p-6 text-center text-muted-foreground text-sm"
      role="status"
    >
      <Inbox size={20} aria-hidden />
      <p>{dispatcher ? "No conversations waiting" : "No conversations assigned to you"}</p>
    </div>
  );
}
function Row({ item, open, selected }: { item: MessagingThread; open: () => void; selected: boolean }) {
  const Icon = item.suppressed || item.disputed ? ShieldAlert : item.waiting ? Hand : MessageSquareLock;
  return (
    <li>
      <button
        type="button"
        id={`thread-${item.id}`}
        className="grid min-h-11 w-full min-w-0 gap-1 border-b px-4 py-3 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-current:bg-accent"
        onClick={open}
        aria-current={selected ? "page" : undefined}
      >
        <span className="flex min-w-0 items-center justify-between gap-2">
          <strong className="min-w-0 break-words font-medium">{item.contact}</strong>
          <ChevronRight className="size-4 shrink-0" aria-hidden />
        </span>
        <span className="break-words text-muted-foreground text-xs">
          {item.account} ·{" "}
          <time dateTime={item.updatedAt}>
            {dateTimeText(new Date(item.updatedAt), undefined, { dateStyle: "short", timeStyle: "short" })}
          </time>
        </span>
        <span className="flex min-w-0 items-start gap-2">
          <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{threadLabel(item)}</span>
        </span>
      </button>
    </li>
  );
}
function Queue({ dispatcher }: { dispatcher: boolean }) {
  const router = useRouter(),
    query = useSearchParams();
  const requested = query.get("thread"),
    id = requestedThread(requested);
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const list = usePrivateQuery(
    `${root}/threads${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    MessagingInbox,
    2500,
  );
  const selection = list.data?.items.find((t) => t.id === id);
  const last = useRef<string | null>(null),
    container = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const back = () => router.replace("/messaging", { scroll: false });
  useEffect(() => {
    if (id) last.current = id;
    else if (last.current && list.data) {
      const prior = last.current;
      last.current = null;
      const el = container.current;
      if (el) {
        el.scrollTop = scroll.current;
        (document.getElementById(`thread-${prior}`) ?? el).focus({ preventScroll: true });
      }
    }
  }, [id, list.data]);
  const reload = () => {
    if (list.issue === "invalid") setPages([]);
    list.reload();
  };
  if (list.issue)
    return (
      <div className="p-4">
        <Failure issue={list.issue} retry={reload} />
      </div>
    );
  if (!list.data)
    return (
      <div className="px-4">
        <Loading label="Loading the private queue…" />
      </div>
    );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        ref={container}
        role="region"
        aria-label="Conversations"
        tabIndex={-1}
        className={`scrollbar-thin w-full shrink-0 overflow-y-auto border-r md:block md:w-80 ${requested ? "hidden" : ""}`}
      >
        <div className="flex min-h-12 items-center justify-between gap-2 border-b px-4 py-3">
          <h2 className="font-semibold text-base">{dispatcher ? "Private queue" : "My conversations"}</h2>
        </div>
        {list.data.items.length ? (
          <ul>
            {list.data.items.map((item) => (
              <Row
                key={item.id}
                item={item}
                selected={id === item.id}
                open={() => {
                  scroll.current = container.current?.scrollTop ?? 0;
                  router.replace(`/messaging?thread=${item.id}`, { scroll: false });
                }}
              />
            ))}
          </ul>
        ) : (
          <InboxEmpty dispatcher={dispatcher} />
        )}
        <div className={`${rowClass} p-4`}>
          {pages.length > 0 && (
            <Button className={actionClass} variant="outline" onClick={() => setPages((p) => p.slice(0, -1))}>
              Previous
            </Button>
          )}
          {list.data.nextCursor && (
            <Button
              className={actionClass}
              variant="outline"
              onClick={() => {
                const next = list.data?.nextCursor;
                if (next) setPages((p) => [...p, next]);
              }}
            >
              Next
            </Button>
          )}
        </div>
      </div>
      {id ? (
        <ThreadPanel key={id} id={id} summary={selection} reload={list.reload} back={back} />
      ) : requested ? (
        <div className="grid content-start gap-4 p-4">
          <Failure issue="missing" />
          <Button className={actionClass} variant="outline" onClick={back}>
            Back
          </Button>
        </div>
      ) : (
        <div className="hidden min-w-0 flex-1 place-content-center justify-items-center gap-2 p-6 text-center text-muted-foreground text-sm md:grid">
          <MessageSquareLock size={24} aria-hidden />
          <p>Choose a conversation to review its status.</p>
        </div>
      )}
    </div>
  );
}
export function MessagingInboxPage() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title="Messaging"
        icon={<MessageSquareLock />}
        className="[&_h1]:text-xl"
        description="Private conversations"
      />
      <MessagingGate area="inbox">{(_, access) => <Queue dispatcher={access.assign} />}</MessagingGate>
    </div>
  );
}
