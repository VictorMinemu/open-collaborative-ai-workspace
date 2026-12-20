"use client";

import type { DmGroupMember, DmSummary } from "@ocw/contracts";
import { Bot, Gauge, Lock, NotebookPen, Settings2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { BotSettingsSheet } from "@/components/bots/bot-settings-sheet";
import { MemoryPanel } from "@/components/bots/memory-panel";
import { LiveChip } from "@/components/browser/live-chip";
import { EmptyState } from "@/components/common/empty-state";
import { ModuleOff, useModule } from "@/components/shell/module-gate";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { useAgentChat } from "@/lib/agent-queries";
import { errorMessage } from "@/lib/api";
import { useAgents } from "@/lib/bots-queries";
import { useBotCapabilities, useBotMemories } from "@/lib/capability-queries";
import { isBotDm, isGroupDm, isHumanDm, useDms } from "@/lib/chat-queries";
import { isPermalinkId, legacyDmRedirect, parsePermalink } from "@/lib/permalink";
import { useMe } from "@/lib/queries";
import { useOfferContext } from "@/lib/use-open-context";
import { cn } from "@/lib/utils";
import type { MentionCandidate } from "./composer";
import { ConversationNotifyMenu } from "./conversation-notify-menu";
import { MessageUnavailable } from "./message-unavailable";
import { PinnedButton } from "./pinned-sheet";
import { BotBadge, GroupAvatars, PrincipalAvatar } from "./principal-avatar";
import {
  type ChatBodyContext,
  DirectChatBody,
  InactiveLine,
  PrivateBotChatView,
} from "./private-bot-chat-view";
import { dirKey, useOrgDirectory } from "./use-chat-directory";

/** "N members" in a group's header: opens the fixed member list (bots badged). */
function GroupMembersPopover({
  members,
  me,
  count,
}: {
  members: DmGroupMember[];
  me: { id: string; name: string };
  count: number;
}) {
  return (
    <Popover>
      <PopoverTrigger
        data-testid="group-members"
        className="rounded-sm font-medium text-foreground/80 underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {count} members
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-2" data-testid="group-members-list">
        <p className="px-2 pt-1 pb-2 text-muted-foreground text-xs">
          Members are fixed. A different set of people starts a new group.
        </p>
        <ul className="grid gap-0.5">
          <li className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
            <PrincipalAvatar kind="user" name={me.name} seed={me.id} className="size-6 text-[10px]" />
            <span className="truncate text-sm">{me.name}</span>
            <span className="text-muted-foreground text-xs">(you)</span>
          </li>
          {members.map((m) => (
            <li key={`${m.kind}:${m.id}`} className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
              <PrincipalAvatar
                kind={m.kind}
                name={m.name}
                avatarUrl={m.avatarUrl}
                seed={m.id}
                className="size-6 text-[10px]"
              />
              <span className="truncate text-sm">{m.name}</span>
              {m.kind === "agent" ? <BotBadge /> : null}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function DmSkeleton() {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4 sm:px-6">
        <Skeleton className="size-8 rounded-[30%]" />
        <Skeleton className="h-4 w-40" />
      </header>
      <div className="flex flex-1 flex-col justify-end gap-5 px-5 pb-6">
        {[55, 80].map((w) => (
          <div key={w} className="flex gap-3">
            <Skeleton className="size-9 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-3.5 w-28" />
              <Skeleton className="h-3.5" style={{ width: `${w}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The DM is gone, or the link belongs to someone else's private chat (never says which, T-04-03-01). */
function DmMissing() {
  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="dm-missing">
      <PageHeader title="Private chat" icon={<Lock />} />
      <EmptyState
        icon={Lock}
        title="This chat isn't available"
        description="It may have been closed, or the link belongs to someone else's private chat."
      >
        <Button render={<Link href="/chat" />}>Back to chat</Button>
      </EmptyState>
    </div>
  );
}

/**
 * `/chat/dm/<id>`. A bot DM of a member whose Bots module is turned off (07.3, D-05 (3)) shows the in-place off
 * state instead of the conversation, and a skeleton while that is being decided (never a flash of the chat); people
 * and groups render as before. A failed permissions fetch counts as on (P-08): the API stays the authority.
 *
 * The conversation gets the DM this gate decided on, never its own read of the list: `useQuery` renders the cache as
 * it is now but tells each subscriber later, so a re-render of the conversation alone (one of its own queries landing
 * just after `/dms`) would show a bot DM before this gate re-renders over it (07.1 CI flash, mobile).
 *
 * A personal agent lives in the Agent section (07.23, D-01, UI-SPEC § 9.2): its DM, and an agent chat's id that an old
 * permalink put here (absent from `/dms`, answered by `GET /agent-chats/:id`), render the skeleton and replace the URL
 * with the Agent section's, `?m=` kept, so the old DM view never flashes. Anything the API does not answer for keeps
 * today's missing state; team bots, people and groups render as before.
 */
export function DmView({ conversationId }: { conversationId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const dms = useDms();
  const bots = useModule("bots");
  const dm = dms.data?.dms.find((d) => d.id === conversationId);
  const gated = !!dm && isBotDm(dm) && bots !== "on";
  // Only once the list has loaded without this id, and only for an id: the API decides whether it is the caller's.
  const unlisted = dms.isSuccess && !dm && isPermalinkId(conversationId);
  const agentChat = useAgentChat(unlisted ? conversationId : null);
  const search = searchParams.toString();
  const target = gated ? null : legacyDmRedirect({ dm, agentChat: agentChat.data, search });
  useEffect(() => {
    if (target) router.replace(target);
  }, [router, target]);
  if (gated) return bots === "off" ? <ModuleOff module="bots" /> : <DmSkeleton />;
  if (target || (unlisted && agentChat.isPending)) return <DmSkeleton />;
  return <DmConversation conversationId={conversationId} dms={dms} dm={dm} />;
}

/**
 * A direct conversation: a private chat with a bot (D-03/D-04: flat, the bot answers every message without an
 * @mention, only the caller can read it), with a person, or a group. Same optimistic send/retry as the channel view.
 * `dms` and `dm` come from `DmView`, which already decided this DM may be shown (or that it is still unknown). The body
 * (messages, composer, read cursor, pins) is the one the Agent section renders too (07.23, `PrivateBotChatView`); this
 * view brings the DM's page header and intros.
 */
function DmConversation({
  conversationId,
  dms,
  dm,
}: {
  conversationId: string;
  dms: ReturnType<typeof useDms>;
  dm: DmSummary | undefined;
}) {
  const searchParams = useSearchParams();
  const { messageId: permalinkId } = parsePermalink(searchParams);
  const meQ = useMe({ enabled: false });
  const me = useMemo(
    () => ({ id: meQ.data?.user.id ?? "", name: meQ.data?.user.name ?? "You" }),
    [meQ.data?.user.id, meQ.data?.user.name],
  );

  // The other party: a bot (3.1 DMs), a person (CHAT-04) or the other members of a group (D-06).
  const bot = dm && isBotDm(dm) ? dm.counterpart : undefined;
  const person = dm && isHumanDm(dm) ? dm.counterpart : undefined;
  const group = dm && isGroupDm(dm) ? dm.counterpart : undefined;
  useOfferContext(
    "channel",
    conversationId,
    dm && !dms.isError
      ? `Chat with ${group ? `${group.members.length + 1} people` : (bot?.name ?? person?.name ?? "someone")}`
      : null,
  );
  const directory = useOrgDirectory();
  // In a group, @mentions offer its members only: a team bot there answers only when mentioned (D-06).
  const groupCandidates = useMemo<MentionCandidate[]>(
    () =>
      (group?.members ?? []).map((m) => {
        const e = directory.byKey.get(dirKey(m.kind, m.id));
        return {
          kind: m.kind,
          id: m.id,
          displayName: m.name,
          handle: e?.handle ?? m.name.toLowerCase().replace(/[^a-z0-9._-]/g, ""),
          avatarUrl: m.avatarUrl,
          subtitle: e?.subtitle ?? null,
          inChannel: true,
        };
      }),
    [group, directory.byKey],
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Bot settings for whoever may configure this bot (its owner; a team bot's managers), per the API.
  const agents = useAgents();
  const canConfigure = !!agents.data?.agents
    .find((a) => a.id === bot?.id)
    ?.viewerCan?.includes("bot.configure");
  const capabilities = useBotCapabilities(canConfigure && bot ? bot.id : null);
  // What the bot remembers about the caller (D-10): the caller's own notes, shown while memory is on or any
  // note exists (a bot whose memory was switched off still lets its human see and clear what it kept).
  const memories = useBotMemories(bot ? bot.id : null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const memoryOn = capabilities.data ? capabilities.data.effective.memory.effective : undefined;
  const showMemory = memoryOn === true || (memories.data?.items.length ?? 0) > 0;

  // ---------------------------------------------------------------- render
  if (dms.isSuccess && !dm) {
    // A permalink never says whether the conversation exists (T-04-03-01).
    if (permalinkId) return <MessageUnavailable />;
    return <DmMissing />;
  }
  if (dms.isError) {
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <PageHeader title="Private chat" icon={<Bot />} />
        <EmptyState icon={Bot} title="Couldn't load this chat" description={errorMessage(dms.error)}>
          <Button variant="outline" onClick={() => void dms.refetch()}>
            Try again
          </Button>
        </EmptyState>
      </div>
    );
  }
  if (!dm || (!bot && !person && !group)) return <DmSkeleton />;

  const personal = bot?.scope === "personal";
  const title = bot?.name ?? person?.name ?? group?.name ?? "Direct message";
  const memberCount = (group?.members.length ?? 0) + 1;
  const privacyLine = bot
    ? personal
      ? "Personal bot · only you can see this chat"
      : "Private chat · only you can see it"
    : group
      ? "only members can see this"
      : `@${person?.handle} · only the two of you can see this`;
  const deactivated = person?.deactivated === true;
  const headerAvatar = bot ? (
    <PrincipalAvatar
      kind="agent"
      name={bot.name}
      avatarUrl={bot.avatarUrl}
      seed={bot.id}
      className="size-8 text-base"
    />
  ) : person ? (
    <PrincipalAvatar
      kind="user"
      name={person.name}
      avatarUrl={person.avatarUrl}
      seed={person.id}
      className="size-8 text-sm"
    />
  ) : group ? (
    <GroupAvatars members={group.members} className="size-8" large />
  ) : null;

  const groupIntro = group ? (
    <div className="px-4 pt-10 pb-4 sm:px-5" data-testid="dm-intro">
      <GroupAvatars members={group.members} className="size-14" large />
      <h2 className="mt-3 font-semibold text-xl tracking-tight">{group.name}</h2>
      <p className="mt-1 max-w-xl text-muted-foreground text-sm">
        This is the start of your group conversation with {memberCount - 1} others.
        {group.members.some((m) => m.kind === "agent")
          ? " Bots here answer only when you @mention them."
          : ""}
      </p>
      <p className="mt-3 inline-flex max-w-xl items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-muted-foreground text-xs">
        <ShieldCheck className="mt-px size-3.5 shrink-0 text-primary" />
        <span>
          Only these {memberCount} members can read it — not other members, not admins. Nobody can be added
          later: a different set of people starts a new group.
        </span>
      </p>
    </div>
  ) : null;

  const personIntro = person ? (
    <div className="px-4 pt-10 pb-4 sm:px-5" data-testid="dm-intro">
      <PrincipalAvatar
        kind="user"
        name={person.name}
        avatarUrl={person.avatarUrl}
        seed={person.id}
        className="size-14 text-xl"
      />
      <h2 className="mt-3 font-semibold text-xl tracking-tight">{person.name}</h2>
      <p className="mt-1 max-w-xl text-muted-foreground text-sm">
        This is the start of your direct messages with {person.name}.
      </p>
      <p className="mt-3 inline-flex max-w-xl items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-muted-foreground text-xs">
        <ShieldCheck className="mt-px size-3.5 shrink-0 text-primary" />
        <span>Only the two of you can read this conversation — not other members, not admins.</span>
      </p>
    </div>
  ) : null;

  const header = (ctx: ChatBodyContext) => (
    <>
      <PageHeader
        icon={headerAvatar}
        title={<span data-testid="dm-title">{title}</span>}
        description={
          // Inline (not inline-flex) so a narrow header ellipsizes the line instead of clipping it.
          <span data-testid="dm-privacy">
            <Lock className="mr-1 inline-block size-3 align-[-1px]" aria-hidden />
            {group ? (
              <>
                <GroupMembersPopover members={group.members} me={me} count={memberCount} />
                {" · "}
              </>
            ) : null}
            {privacyLine}
          </span>
        }
        actions={
          <>
            {/* 07.8-26 (UI-SPEC Surface 1b): a bot's open browser in this conversation, first in the cluster. */}
            <LiveChip conversationId={dm.id} />
            <PinnedButton count={ctx.pinsCount} onClick={ctx.openPins} />
            <ConversationNotifyMenu
              conversation={{ id: dm.id, kind: dm.kind === "group" ? "group" : "dm" }}
              lastSeq={ctx.lastSeq}
              latestMessageId={ctx.latestMessageId}
            />
            {bot && (canConfigure || showMemory) ? (
              <>
                {showMemory ? (
                  <Tooltip content={`What ${bot.name} remembers about you`}>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`What ${bot.name} remembers about you`}
                      data-testid="bot-memory"
                      onClick={() => setMemoryOpen(true)}
                      className="max-sm:w-8 max-sm:px-0!"
                    >
                      <NotebookPen />
                      <span className="max-sm:sr-only">Memory</span>
                    </Button>
                  </Tooltip>
                ) : null}
                {canConfigure && capabilities.data ? (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    data-testid="dm-usage"
                    aria-label={`${capabilities.data.usage.today} of ${capabilities.data.usage.limit} replies used today`}
                    className={cn(
                      "hidden h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs tabular-nums outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:inline-flex",
                      capabilities.data.usage.today >= capabilities.data.usage.limit
                        ? "border-destructive/30 text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    <Gauge className="size-3.5" aria-hidden />
                    {capabilities.data.usage.today} / {capabilities.data.usage.limit} today
                  </button>
                ) : null}
                {canConfigure ? (
                  <Tooltip content="Bot settings">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Bot settings"
                      data-testid="bot-settings"
                      onClick={() => setSettingsOpen(true)}
                    >
                      <Settings2 />
                    </Button>
                  </Tooltip>
                ) : null}
              </>
            ) : null}
          </>
        }
      />
      {bot && canConfigure ? (
        <BotSettingsSheet agentId={bot.id} open={settingsOpen} onOpenChange={setSettingsOpen} />
      ) : null}
      {bot && (showMemory || memoryOpen) ? (
        <MemoryPanel
          agentId={bot.id}
          botName={bot.name}
          open={memoryOpen}
          onOpenChange={setMemoryOpen}
          memoryOn={memoryOn ?? true}
        />
      ) : null}
    </>
  );

  const rootProps = {
    "data-testid": "dm-view",
    "data-conversation-id": dm.id,
    "data-dm-kind": dm.counterpart.kind,
  };

  if (bot) {
    return (
      <PrivateBotChatView
        conversationId={conversationId}
        bot={bot}
        header={header}
        archived={!!dm.archivedAt}
        unavailable={<DmMissing />}
        rootProps={rootProps}
      />
    );
  }

  // Every live DM takes files (CHAT-12, P-10).
  const canAttach = !deactivated && !dm.archivedAt;
  return (
    <DirectChatBody
      conversationId={conversationId}
      header={header}
      intro={personIntro ?? groupIntro}
      placeholder={`Message ${title}`}
      readOnly={!!dm.archivedAt || deactivated}
      inactiveLine={
        deactivated ? (
          <InactiveLine kind="user">
            {`${title} is no longer active in this workspace. The history stays readable here.`}
          </InactiveLine>
        ) : null
      }
      canAttach={canAttach}
      dropLabel={group ? title : `your conversation with ${title}`}
      candidates={groupCandidates}
      mentions={!!group}
      pinsName={title}
      unavailable={<DmMissing />}
      rootProps={rootProps}
    />
  );
}
