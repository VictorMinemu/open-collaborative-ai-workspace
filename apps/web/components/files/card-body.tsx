"use client";
import type { CardFile, CardFileRef, CardRoot } from "@ocw/contracts";
import {
  ArrowUpRight,
  CalendarClock,
  Check,
  ChevronLeft,
  Ellipsis,
  Lock,
  Plug,
  Puzzle,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef } from "react";
import { toast } from "sonner";
import { agentChatPath, scheduledPath } from "@/components/agent/model";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { isApiError } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { cardHref, cardTarget, fetchCardText, useCardText, useFileCard } from "@/lib/file-card-queries";
import { ROOT_TITLES } from "@/lib/files-tree";
import { skillFileSource, useSkillFile } from "@/lib/skills-queries";
import { cn } from "@/lib/utils";
import { FileViewer } from "./file-viewer";
import { MarkdownBody } from "./markdown-body";

const labels = {
  automation: "Open in Jobs",
  connector: "Open connector page",
  "skill-card": "Open skill",
};
const icons = { automation: CalendarClock, connector: Plug, "skill-card": Puzzle };
const when = (iso: string) =>
  dateTimeText(new Date(iso), undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function CardRowMenu({
  target,
  title,
  open,
  onOpenChange,
}: {
  target: CardFileRef;
  title: string;
  open: boolean;
  onOpenChange: (value: boolean) => void;
}) {
  const router = useRouter();
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  async function copy() {
    try {
      await navigator.clipboard.writeText((await fetchCardText(target)).text);
      toast.success("Text copied.");
    } catch {
      toast.error("Couldn’t copy the text. Try opening the card.");
    }
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            tabIndex={-1}
            aria-label={"Actions for " + title}
            onClick={stop}
            onPointerDown={stop}
            onKeyDown={stop}
            className="text-muted-foreground max-lg:size-11"
          >
            <Ellipsis />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => router.push(cardHref(target, true))}>
          {target.root === "skill-card" ? "View source" : "View as text"}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => router.push(cardTarget(target))}>
          {labels[target.root]}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void copy()}>Copy text</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function CardFacts({ card, agentId }: { card: CardFile; agentId: string }) {
  const facts: Array<[string, ReactNode]> = [];
  if (card.kind === "automation") {
    const reminder = card.reminder !== undefined;
    facts.push(
      [reminder ? "When" : "Schedule", card.schedule],
      [reminder ? "Next" : "Next runs", card.next.map(when).join(" · ") || "Not scheduled"],
    );
    if (reminder)
      facts.push([
        "Says",
        <p className="whitespace-pre-wrap" key="note">
          {card.reminder}
        </p>,
      ]);
    else
      facts.push(
        ["Model", card.model ?? "Default model"],
        ["Notifies you", card.notify ? "When it finishes" : "Only when it fails"],
        ["May do alone", card.permissions.join(" · ") || "Nothing without asking"],
        ["Last run", card.lastRun ? card.lastRun.status + " · " + when(card.lastRun.at) : "Not run yet"],
      );
    facts.push([
      "Its chat",
      card.conversationId ? (
        <Link
          key="chat"
          href={agentChatPath(agentId, card.conversationId)}
          className="inline-flex items-center text-primary-text hover:underline max-lg:min-h-11"
        >
          {card.chat || "Open chat"}
        </Link>
      ) : (
        "A chat you can’t open"
      ),
    ]);
  } else if (card.kind === "connector") {
    facts.push(
      [
        "Service",
        <span key="service">
          {card.title} <span className="font-mono text-muted-foreground text-[13px]">{card.host}</span>
        </span>,
      ],
      [
        "Status",
        <Badge
          key="connection"
          variant={
            card.status.startsWith("Need")
              ? "warning"
              : card.status === "Not connected"
                ? "outline"
                : "success"
          }
        >
          {card.status}
        </Badge>,
      ],
      [
        "Your accounts",
        card.organizationAccount
          ? "The organization’s account"
          : card.status === "Agent account"
            ? "The agent’s account"
            : card.accounts.map((a) => a.label + (a.isDefault ? " (default)" : "")).join(" · ") ||
              "Not connected",
      ],
      ["Tools", card.breakdown ?? String(card.tools)],
      ["Asks before", card.approvals ?? String(card.asks)],
    );
  } else {
    facts.push(
      [
        "Description",
        <p className="line-clamp-4" key="description">
          {card.description}
        </p>,
      ],
      [
        "Scope",
        <span key="scope">
          <Badge variant="outline">{card.scope}</Badge> {card.owner ? "by " + card.owner : ""}
        </span>,
      ],
      ["Version", card.version + " · " + card.label],
      ["In use", card.required ? "Required" : "Installed"],
      [
        "Allowed tools",
        card.allowedTools.length ? (
          <span key="tools" className="flex flex-wrap gap-1">
            {card.allowedTools.map((t) => (
              <Badge variant="outline" className="max-w-full break-all font-mono" key={t}>
                {t}
              </Badge>
            ))}
          </span>
        ) : (
          "The chat’s tools"
        ),
      ],
      ["Files", card.files.length + " " + (card.files.length === 1 ? "file" : "files")],
    );
  }
  return (
    <dl className="grid gap-y-3 rounded-xl border bg-card p-4">
      {facts.map(([label, value]) => (
        <div
          key={label}
          className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-1 @[32rem]:grid-cols-[10rem_minmax(0,1fr)]"
        >
          <dt className="pt-0.5 text-muted-foreground text-xs">{label}</dt>
          <dd className="min-w-0 break-words text-sm">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
function CardLoading() {
  return (
    <div aria-busy className="grid gap-3 p-5">
      <Skeleton className="mb-2 h-5 w-48" />
      {[1, 2, 3, 4, 5].map((n) => (
        <Skeleton key={n} className="h-4 w-full" />
      ))}
    </div>
  );
}
export function EmptyCardRoot({ root, agentId, name }: { root: CardRoot; agentId: string; name: string }) {
  const Icon = icons[root];
  const info = {
    automation: [
      "Nothing scheduled",
      "Ask " + name + " to remind you of something or to run a task on a schedule.",
      "Open Jobs",
      scheduledPath(agentId),
    ],
    connector: [
      "No connectors yet",
      "Connect a service in Settings › Connections, then " + name + " can use it for you.",
      "Open Connections",
      "/settings/connections",
    ],
    "skill-card": [
      "No skills in use",
      "Skills teach your agents how you do things.",
      "Open Skills",
      "/skills",
    ],
  } as const;
  const [title, description, action, href] = info[root];
  return (
    <section
      className="m-auto grid max-w-sm justify-items-center gap-3 p-6 text-center"
      data-testid="files-root-panel"
      data-root={root}
    >
      <Icon aria-hidden className="size-6 text-muted-foreground" />
      <h2 className="font-semibold text-base">{title}</h2>
      <p className="text-muted-foreground text-sm">{description}</p>
      <Link className={cn(buttonVariants({ variant: "outline" }), "max-lg:min-h-11")} href={href}>
        {action}
      </Link>
    </section>
  );
}

type SkillCard = Extract<CardFile, { kind: "skill" }>;
function SkillFileView({
  card,
  path,
  close,
  back,
}: {
  card: SkillCard;
  path: string;
  close: () => void;
  back?: ReactNode;
}) {
  const known = card.files.includes(path);
  const file = useSkillFile(known ? card.id : null, card.seq ?? null, path);
  if (!known || file.isError || !card.seq)
    return (
      <p role="alert" className="m-auto p-4">
        This file isn’t available.
      </p>
    );
  if (!file.data) return <CardLoading />;
  const source = skillFileSource({
    skillId: card.id,
    title: card.title,
    version: card.seq,
    file: file.data,
    canEdit: false,
  });
  return <FileViewer source={source} adapters={{}} host="files" onClose={close} back={back} />;
}
function CardText({ target }: { target: CardFileRef }) {
  const q = useCardText(target, true);
  if (q.isPending) return <CardLoading />;
  if (q.isError)
    return (
      <div className="m-auto text-sm" role="alert">
        Couldn’t load the text.{" "}
        <Button className="max-lg:min-h-11" variant="link" onClick={() => void q.refetch()}>
          Try again
        </Button>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="card-text">
      <MarkdownBody text={q.data.text} headingLevel={2} />
    </div>
  );
}
export function CardBody({
  target,
  text,
  file,
  close,
  back,
  focus,
}: {
  target: CardFileRef;
  text: boolean;
  file: string | null;
  close: () => void;
  back: boolean;
  focus: boolean;
}) {
  const q = useFileCard(target);
  const router = useRouter();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const card = q.data;
  useEffect(() => {
    if (focus && card) titleRef.current?.focus();
  }, [focus, card]);
  const action = labels[target.root];
  const Icon = icons[target.root];
  const backButton = back ? (
    <Button
      variant="ghost"
      className="size-11"
      size="icon-sm"
      onClick={close}
      aria-label={"Back to " + ROOT_TITLES[target.root]}
    >
      <ChevronLeft />
    </Button>
  ) : null;
  if (q.isError)
    return (
      <div className="m-auto grid gap-2 p-5 text-center text-sm" role="alert">
        {isApiError(q.error, 404) ? "This file isn’t available." : "Couldn’t open this card."}
        {!isApiError(q.error, 404) ? (
          <Button variant="outline" onClick={() => void q.refetch()}>
            Try again
          </Button>
        ) : null}
        <Button className="max-lg:min-h-11" variant="link" onClick={close}>
          Back to Docs
        </Button>
      </div>
    );
  if (!card) return <CardLoading />;
  if (file && card.kind === "skill")
    return <SkillFileView card={card} path={file} close={close} back={backButton} />;
  const reminder = card.kind === "automation" && card.reminder !== undefined;
  const kind = reminder ? "reminder" : card.kind;
  const label =
    kind === "automation"
      ? "Scheduled task"
      : kind === "skill"
        ? "Skill"
        : kind === "connector"
          ? "Connector"
          : "Reminder";
  return (
    <section
      className="@container flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="card-body"
      data-card-kind={kind}
      data-type="card"
      data-mode={text ? "text" : "card"}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5">
        {backButton}
        <span className="flex min-w-0 flex-1 items-center gap-2 px-2">
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-medium text-sm">{card.title}</span>
        </span>
        <Tabs
          value={text ? "text" : "card"}
          onValueChange={(v) => router.replace(cardHref(target, v === "text"))}
          className="order-last basis-full px-2 @[35rem]:order-none @[35rem]:basis-auto"
        >
          <TabsList data-testid="card-mode" aria-label="Display">
            <TabsTrigger value="card">View card</TabsTrigger>
            <TabsTrigger value="text">{card.kind === "skill" ? "View source" : "View as text"}</TabsTrigger>
          </TabsList>
        </Tabs>
        <Link
          href={cardTarget(target)}
          data-testid="card-open"
          aria-label={action}
          className={cn(
            buttonVariants({ variant: "outline", size: "sm" }),
            "max-lg:min-h-11 max-lg:min-w-11",
          )}
        >
          <ArrowUpRight aria-hidden />
          <span className="hidden @[42rem]:inline">{action}</span>
        </Link>
        {!back ? (
          <Button variant="ghost" size="icon-sm" aria-label="Close file" onClick={close}>
            <X />
          </Button>
        ) : null}
      </div>
      {text ? (
        card.kind === "skill" ? (
          <SkillFileView card={card} path="SKILL.md" close={() => router.replace(cardHref(target))} />
        ) : (
          <CardText target={target} />
        )
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <article className="mx-auto grid w-full max-w-3xl gap-4 p-4 @[35rem]:p-6">
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span className="flex items-center gap-2 font-medium text-[11.5px] uppercase tracking-wide">
                <Icon aria-hidden className="size-4" />
                {label}
              </span>
              {card.kind === "automation" && !card.enabled ? (
                <Badge variant="outline">{card.ended ? "Ended" : "Paused"}</Badge>
              ) : card.kind === "skill" ? (
                <Badge variant="outline">
                  {card.required ? <Lock /> : <Check />}
                  {card.required ? "Required" : "Installed"}
                </Badge>
              ) : null}
            </div>
            <h2 tabIndex={-1} className="break-words font-semibold text-[15px] outline-none" ref={titleRef}>
              {card.title}
            </h2>
            <CardFacts agentId={target.agentId} card={card} />
          </article>
        </div>
      )}
    </section>
  );
}
