"use client";
import { type MessagingConsents as Consents, MessagingConsents, MessagingProfile } from "@ocw/contracts";
import { ArrowLeft, FileCheck2, MessageCircle, Send, ShieldQuestion } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { providers } from "./accounts";
import {
  actionClass,
  bodyClass,
  Failure,
  Loading,
  MessagingGate,
  note,
  root,
  rowClass,
  useAction,
  usePrivateQuery,
} from "./private";
import { PublicSummary } from "./profile";
export function ConsentReview({ item, refresh }: { item: Consents[number]; refresh: () => void }) {
  const action = useAction();
  function decide(decision: "approved" | "withdrawn" | "declined") {
    void action.run(
      (signal) =>
        api.post(`${root}/consents/${item.id}`, {
          schema: MessagingProfile,
          signal,
          body: { expectedRevision: item.revision, decision },
        }),
      refresh,
    );
  }
  const telegram = item.provider === "telegram";
  const Channel = telegram ? Send : MessageCircle;
  return (
    <section
      className="@container grid min-w-0 gap-4 rounded-xl border bg-card p-4 sm:p-5"
      data-channel={item.provider}
    >
      <h3 className="flex min-w-0 items-center gap-2.5">
        <span
          className={
            telegram
              ? "rounded-lg bg-sky-500/10 p-2 text-sky-700 dark:text-sky-300"
              : "rounded-lg bg-emerald-500/10 p-2 text-emerald-700 dark:text-emerald-300"
          }
        >
          <Channel className="size-4" aria-hidden />
        </span>
        <span className="grid min-w-0 gap-0.5">
          <span className="font-semibold text-[15px] [overflow-wrap:anywhere]">{item.account}</span>
          <span className="text-xs text-muted-foreground">{providers[item.provider]}</span>
        </span>
      </h3>
      <PublicSummary profile={item} provider={item.provider} />
      {item.consent === "pending" && (
        <>
          <p className={note}>
            Approval allows your agent to answer external contacts using only this public revision. Your
            private chats, tools and memory stay private. Your agent’s daily limit also applies.
          </p>
          <div className={rowClass}>
            <Button className={actionClass} disabled={action.busy} onClick={() => decide("approved")}>
              Approve public replies
            </Button>
            <Button
              variant="outline"
              className={actionClass}
              disabled={action.busy}
              onClick={() => decide("declined")}
            >
              Decline
            </Button>
          </div>
        </>
      )}
      {item.consent === "approved" && (
        <>
          <p className={note}>
            Withdrawing stops new automated replies and cancels pending work. An attempted send may still
            arrive.
          </p>
          <Button
            variant="outline"
            className={actionClass}
            disabled={action.busy}
            onClick={() => decide("withdrawn")}
          >
            Withdraw approval
          </Button>
        </>
      )}
      {action.issue && (
        <Failure
          issue={action.issue}
          retry={refresh}
          conflict="This proposal changed. Review the current revision."
        />
      )}
    </section>
  );
}
function List() {
  const { data, issue, reload } = usePrivateQuery(`${root}/consents`, MessagingConsents, 5000);
  if (issue) return <Failure issue={issue} retry={reload} />;
  if (!data) return <Loading label="Checking public replies…" />;
  return (
    <div className={bodyClass}>
      <p className={note}>
        Review what each assistant may say publicly. Changes to its scope require your approval again.
      </p>
      {data.length ? (
        data.map((item) => <ConsentReview key={item.id} item={item} refresh={reload} />)
      ) : (
        <p className={rowClass}>
          <FileCheck2 size={16} aria-hidden />
          No public replies to review.
        </p>
      )}
    </div>
  );
}
export function OwnerConsents({ backHref }: { backHref: string | null }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        title="Public replies"
        icon={<ShieldQuestion />}
        className="[&_h1]:text-xl"
        actions={
          backHref ? (
            <Link href={backHref} className="flex min-h-11 items-center gap-2 text-sm">
              <ArrowLeft size={16} />
              Back
            </Link>
          ) : null
        }
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[752px] px-4 py-6">
          <MessagingGate>{() => <List />}</MessagingGate>
        </div>
      </div>
    </div>
  );
}
