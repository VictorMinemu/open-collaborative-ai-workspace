"use client";

import {
  type AgentCard,
  type AgentCardStatus,
  type SessionArtifactItem,
  WORK_SESSION_CARD_LABELS,
  workSessionCardOf,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ArrowRight, Bell, BellRing, Clock, Cpu, type LucideIcon, Server } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { FullAccessBadge } from "@/components/work-zone/full-access-badge";
import { RUNTIMES, RuntimeLogo } from "@/components/work-zone/meta";
import { errorMessage } from "@/lib/api";
import {
  followCard,
  type LaunchCommand,
  launchCommand,
  resultCommand,
  type WorkCardSource,
  workCardQuery,
} from "@/lib/card-queries";
import { useMembers } from "@/lib/queries";
import { useRealtimeStatus, useTopic } from "@/lib/realtime";
import { cn, relativeTime } from "@/lib/utils";
import { useWorkSessionScope } from "@/lib/workzone-queries";

/**
 * The live Work Zone card of a bot-started session (07.16, D-12, PD-12, PD-20; ADR-0031). The server composes it
 * (platform-owned) and every reader of the conversation sees the same card, so it shows only the viewer-neutral facts
 * `workSessionCardOf` reads: runtime, the repository's name, device, model, mode, step and the last update. It never
 * shows a prompt, output or title, whatever the card carries (E13). The one card renderer (`AgentCardView`) keeps the
 * shell (kind row, workspace badge, status pill, notices) and puts these parts in it; a proposal card (with an
 * `approval`) is never live and keeps `WorkZoneProposalCard`.
 */

/** The live card's pill word: the server's label first, else the session's own word for the status. */
const STATUS_WORD: Record<AgentCardStatus, string> = {
  running: "Working",
  pending: "Waiting",
  info: "Idle",
  succeeded: "Ended",
  failed: "Failed",
  cancelled: "Stopped",
};

export function workSessionStatusWord(status: AgentCardStatus, label?: string | undefined): string {
  return label ?? STATUS_WORD[status] ?? "Working";
}

/** The card's Updated value as "2 minutes ago", re-read every 30 s; a value that is not a time is shown as it came. */
function useUpdatedText(value: string | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  const at = value ? Date.parse(value) : Number.NaN;
  const valid = Number.isFinite(at);
  useEffect(() => {
    if (!valid) return;
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [valid]);
  if (!value) return null;
  return valid ? relativeTime(new Date(at).toISOString(), now) : value;
}

/**
 * The live card's heading: the runtime's logo, the server's title ("Work Zone · billing-api"), and under it the runtime
 * and mode, with the Full access badge in place of the mode when the session runs without prompts.
 */
export function WorkSessionCardHeading({ card, titleId }: { card: AgentCard; titleId: string }) {
  const facts = workSessionCardOf(card);
  if (!facts) return null;
  const runtime = facts.runtime ? RUNTIMES[facts.runtime].label : null;
  const sub = [runtime, facts.fullAccess ? null : facts.mode].filter((v): v is string => !!v).join(" · ");
  return (
    <div className="flex min-w-0 items-center gap-3" data-testid="wz-live-heading">
      {facts.runtime ? (
        <RuntimeLogo runtime={facts.runtime} className="size-9 rounded-lg" />
      ) : (
        <span
          aria-hidden
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
        >
          <Activity className="size-4" />
        </span>
      )}
      <div className="grid min-w-0 flex-1 gap-0.5">
        <h3
          id={titleId}
          data-testid="agent-card-title"
          className="truncate font-semibold text-[15px] leading-snug"
          title={card.title}
        >
          {card.title}
        </h3>
        {sub || facts.fullAccess ? (
          <p
            data-testid="wz-live-sub"
            className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted-foreground leading-4"
          >
            {sub ? <span className="truncate">{sub}</span> : null}
            {/* In place of the mode: the session runs without prompts (D-04), under the title so it never squeezes it. */}
            {facts.fullAccess ? <FullAccessBadge className="h-5 px-1.5 text-[11px]" /> : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function Fact({
  label,
  testId,
  icon: Icon,
  children,
}: {
  label: string;
  testId: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[11.5px] text-muted-foreground">{label}</dt>
      <dd data-testid={testId} className="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-5">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate">{children}</span>
      </dd>
    </div>
  );
}

/** The live card's facts and its actions (Open session, Follow), under the heading. */
export function WorkSessionCard({ messageId, card }: { messageId: string; card: AgentCard }) {
  const qc = useQueryClient();
  const facts = workSessionCardOf(card);
  const updated = useUpdatedText(facts?.updatedAt ?? null);
  if (!facts) return null;
  const open = card.actions.find((a) => a.kind === "open");
  const followAction = card.actions.find((a) => a.kind === "follow");
  const following = card.following === true;
  const showFollow = !!followAction && (card.viewerCan ?? []).includes("follow");
  const toggleFollow = () =>
    void followCard(qc, messageId, !following, card).catch((err) => toast.error(errorMessage(err)));
  const L = WORK_SESSION_CARD_LABELS;

  return (
    <>
      <div className="px-3.5 pb-3.5" data-live-session={facts.workSessionId}>
        <dl
          data-testid="wz-live-facts"
          className="grid grid-cols-1 gap-x-4 gap-y-2.5 rounded-lg bg-muted/40 px-3 py-2.5 md:grid-cols-2 dark:bg-white/[0.03]"
        >
          {facts.device ? (
            <Fact label={L.device} testId="wz-live-device" icon={Server}>
              {facts.device}
            </Fact>
          ) : null}
          {facts.model ? (
            <Fact label={L.model} testId="wz-live-model" icon={Cpu}>
              {facts.model}
            </Fact>
          ) : null}
          {facts.step ? (
            <Fact label={L.step} testId="wz-live-step" icon={Activity}>
              {facts.step}
            </Fact>
          ) : null}
          {updated ? (
            <Fact label={L.updated} testId="wz-live-updated" icon={Clock}>
              {facts.updatedAt && Number.isFinite(Date.parse(facts.updatedAt)) ? (
                <time dateTime={facts.updatedAt}>{updated}</time>
              ) : (
                updated
              )}
            </Fact>
          ) : null}
        </dl>
      </div>
      <div
        data-testid="agent-card-actions"
        className="flex flex-wrap items-center gap-2 border-t bg-muted/35 px-3.5 py-2.5 dark:bg-white/[0.02]"
      >
        <Link
          href={`/work-zone/${encodeURIComponent(facts.workSessionId)}`}
          data-testid="agent-card-open"
          className={cn(buttonVariants({ size: "sm" }), "max-md:h-11 max-md:w-full")}
        >
          {open?.label ?? "Open session"}
          <ArrowRight />
        </Link>
        {showFollow ? (
          <Button
            size="sm"
            variant={following ? "secondary" : "ghost"}
            aria-pressed={following}
            data-testid="agent-card-follow"
            onClick={toggleFollow}
            className="max-md:h-11 max-md:w-full"
          >
            {following ? <BellRing /> : <Bell />}
            {following ? "Following" : followAction.label}
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** The platform launch and its human initiator are distinct from bot session cards. */
export function LaunchCardView({
  card,
  initiator,
  busy,
  command,
}: {
  card: AgentCard;
  initiator: string;
  busy: boolean;
  command: (value: LaunchCommand) => void;
}) {
  const binding = card.workCard;
  if (binding?.kind !== "launch") return null;
  const open = card.actions.some(
    (action) => action.kind === "open" && action.target === `/work-zone/${binding.sessionId}`,
  );
  const follow =
    typeof card.following === "boolean" &&
    card.viewerCan?.includes("follow") &&
    card.actions.some((action) => action.kind === "follow");
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="flex items-center gap-2 text-muted-foreground">
          <Activity aria-hidden className="size-4" /> Work Zone
        </span>
        <span className="font-medium" role="status">
          {workSessionStatusWord(card.status, card.statusLabel)}
        </span>
      </header>
      <div className="grid min-w-0 gap-1 wrap-anywhere">
        <h3 className="font-semibold">{card.title}</h3>
        <p className="text-sm text-muted-foreground">
          Started by <bdi>{initiator}</bdi>
        </p>
      </div>
      <dl className="grid grid-cols-1 gap-2 text-sm md:grid-cols-2">
        {["Runtime", "Host", "Progress"].map((label) => {
          const value = card.fields.find((field) => field.label === label)?.value;
          return value ? (
            <div className="min-w-0" key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="wrap-anywhere">{value}</dd>
            </div>
          ) : null;
        })}
      </dl>
      <div className="flex flex-col gap-2 md:flex-row">
        {open ? (
          <Button
            type="button"
            className="max-md:h-11 max-md:w-full"
            disabled={busy}
            onClick={() => command("open")}
          >
            Open session
            <ArrowRight aria-hidden />
          </Button>
        ) : null}
        {follow ? (
          <Button
            type="button"
            variant="outline"
            className="max-md:h-11 max-md:w-full"
            aria-pressed={card.following}
            disabled={busy}
            onClick={() => command(card.following ? "unfollow" : "follow")}
          >
            {card.following ? "Unfollow" : "Follow"}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function OpenableLaunch({
  card,
  busy,
  run,
}: {
  card: AgentCard;
  busy: boolean;
  run: (command: LaunchCommand, navigate: (path: string) => void) => void;
}) {
  const router = useRouter();
  const initiator = card.workCard?.initiatorId;
  const name = useMembers().data?.members.find((member) => member.userId === initiator)?.displayName;
  return (
    <LaunchCardView
      card={card}
      initiator={name || initiator || "a member"}
      busy={busy}
      command={(command) => run(command, (target) => router.push(target))}
    />
  );
}

export function ResultCardView({
  item,
  busy,
  run,
}: {
  item: SessionArtifactItem;
  busy: boolean;
  run: (action: "preview" | "download") => void;
}) {
  return (
    <>
      <p className="text-sm text-muted-foreground">Work Zone result</p>
      <h3 className="font-semibold wrap-anywhere">
        <bdi>{item.filename}</bdi>
      </h3>
      <p className="text-sm text-muted-foreground">
        Version {item.version} · {item.sizeBytes} bytes
      </p>
      <div className="flex flex-col gap-2 md:flex-row">
        <Button
          type="button"
          variant="outline"
          className="max-md:h-11 max-md:w-full"
          disabled={busy}
          onClick={() => run("preview")}
        >
          Preview
        </Button>
        {item.canDownload ? (
          <Button
            type="button"
            className="max-md:h-11 max-md:w-full"
            disabled={busy}
            onClick={() => run("download")}
          >
            Download
          </Button>
        ) : null}
      </div>
      {!item.canDownload ? (
        <p className="text-sm text-muted-foreground">Preview only. Download requires separate permission.</p>
      ) : null}
    </>
  );
}

export function ResultPreview({ text }: { text: string }) {
  return (
    <pre className="whitespace-pre-wrap wrap-anywhere text-sm" dir="auto">
      {text}
    </pre>
  );
}

export function WorkCardNotice({ source }: { source: WorkCardSource }) {
  const qc = useQueryClient();
  const scope = useWorkSessionScope(source.binding.sessionId);
  const online = useRealtimeStatus() === "open";
  const enabled = online && !!scope.viewer && scope.current();
  const options = workCardQuery(qc, scope, source);
  // Detached readers also need the source and file access invalidations.
  useTopic(scope.viewer ? `conv:${source.conversationId}` : null, () => {});
  useTopic(scope.viewer ? `ws:${scope.id}` : null, () => {});
  const query = useQuery({ ...options, enabled });
  const { refetch } = query;
  const active = useRef<AbortController | null>(null);
  const region = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const [preview, setPreview] = useState<{ item: SessionArtifactItem; text: string } | null>(null);
  const data = enabled && !query.isFetching && !query.isError ? query.data : undefined;
  useEffect(() => {
    if (!data) return;
    const expiry =
      data.kind === "result"
        ? setTimeout(
            () => void refetch(),
            Math.max(1, Math.min(2_147_000_000, Date.parse(data.item.expiresAt) - Date.now())),
          )
        : undefined;
    return () => {
      clearTimeout(expiry);
      setPreview(null);
      active.current?.abort();
      active.current = null;
    };
  }, [data, refetch]);
  useEffect(() => {
    if (refused) region.current?.focus();
  }, [refused]);
  const run = async (command: LaunchCommand | "preview" | "download", navigate?: (path: string) => void) => {
    if (!data || active.current || busy || refused) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      if (command === "preview" || command === "download") {
        if (data.kind !== "result") return;
        const text = await resultCommand(qc, scope, source, data, command, controller.signal);
        if (text !== undefined && !controller.signal.aborted && scope.current())
          setPreview({ item: data.item, text });
      } else if (navigate) await launchCommand(qc, scope, source, data, command, controller.signal, navigate);
    } catch {
      if (!controller.signal.aborted && scope.current()) {
        setRefused(true);
        qc.getQueryCache().find({ queryKey: options.queryKey, exact: true })?.reset();
      }
    } finally {
      if (active.current === controller) active.current = null;
      setBusy(false);
    }
  };
  const retry = () => {
    setRefused(false);
    void query.refetch();
  };
  return (
    <section
      aria-label="Work Zone update"
      ref={region}
      tabIndex={-1}
      aria-busy={busy || query.isFetching}
      className="grid min-w-0 gap-3 rounded-xl border bg-card p-4 text-card-foreground"
    >
      {!online ? (
        <p role="status">Waiting for a connection to Work Zone.</p>
      ) : !scope.viewer || refused || query.isError ? (
        <div className="grid justify-items-start gap-2">
          <p role="alert">This Work Zone update is unavailable.</p>
          {enabled ? (
            <Button type="button" variant="outline" className="max-md:h-11" onClick={retry}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : !data ? (
        <p role="status">Checking Work Zone access…</p>
      ) : data.kind === "result" ? (
        <>
          <ResultCardView item={data.item} busy={busy} run={run} />
          {preview?.item === data.item ? (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open) {
                  setPreview(null);
                  region.current?.focus();
                }
              }}
            >
              <DialogContent>
                <DialogTitle className="wrap-anywhere">{data.item.filename}</DialogTitle>
                <DialogDescription>Plain text preview of version {data.item.version}</DialogDescription>
                <DialogBody>
                  <ResultPreview text={preview.text} />
                </DialogBody>
              </DialogContent>
            </Dialog>
          ) : null}
        </>
      ) : (
        <OpenableLaunch card={data.card} busy={busy} run={run} />
      )}
    </section>
  );
}
