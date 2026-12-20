"use client";

import type { Member, WorkPrompt, WorkSession } from "@ocw/contracts";
import type { PresentUser } from "@ocw/realtime-client";
import { Bell, BellOff, Users } from "lucide-react";
import { useMemo } from "react";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { PresenceStack, workPresenceLabel } from "@/components/presence/presence-stack";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useMembers } from "@/lib/queries";
import { usePresence, useRealtimeStatus } from "@/lib/realtime";
import type { useWorkSessionFollow } from "@/lib/use-work-live";
import { absentParticipants, FORMER_MEMBER } from "./session-owner/owner-chip";

interface PeopleInput {
  session: WorkSession;
  prompts: readonly WorkPrompt[];
  me: string | null;
  members: readonly Pick<Member, "userId" | "displayName" | "avatarUrl">[];
  present: readonly PresentUser[];
  availability: "ready" | "checking" | "offline";
  locale: string;
}

/** Only the live topic gives a person an activity. History names other participants,
 * including a bot in its own right, without making its sponsor an active author. */
export function sessionPeople({ session, prompts, me, members, present, availability, locale }: PeopleInput) {
  const directory = new Map(members.map((member) => [member.userId, member]));
  const member = directory.get(session.createdBy);
  const owner = {
    ownerId: session.createdBy,
    name: session.createdByName ?? member?.displayName ?? null,
    avatarUrl: member?.avatarUrl ?? null,
  };
  const participants = new Map<string, string>();
  const agents = new Map<string, string>();
  if (availability === "ready") {
    participants.set(owner.ownerId, owner.name ?? FORMER_MEMBER);
    if (session.startedByAgent)
      agents.set(session.startedByAgent.agentId, session.startedByAgent.displayName);
    for (const prompt of prompts) {
      if (prompt.authorAgent) agents.set(prompt.authorAgent.agentId, prompt.authorAgent.displayName);
      else if (prompt.authorUserId !== owner.ownerId)
        participants.set(
          prompt.authorUserId,
          prompt.authorName ?? directory.get(prompt.authorUserId)?.displayName ?? "Someone",
        );
    }
  }
  const avatar = (id: string) => directory.get(id)?.avatarUrl ?? null;
  const here = (availability === "ready" ? present : []).map((person) => ({
    userId: person.userId,
    state: person.state,
    name: participants.get(person.userId) ?? directory.get(person.userId)?.displayName ?? "Someone",
    avatarUrl: avatar(person.userId),
    label: workPresenceLabel(person, locale),
  }));
  const active = new Set(here.map((p) => p.userId));
  const viewers = here.filter((p) => p.userId !== me);
  const absent = absentParticipants(participants, active, me, owner.ownerId).map(([userId, name]) => ({
    userId,
    name,
    avatarUrl: avatar(userId),
  }));
  const rows = [
    ...here.map((p) => ({ ...p, kind: "user" as const })),
    ...[...participants]
      .filter(([id]) => !active.has(id))
      .map(([userId, name]) => ({
        kind: "user" as const,
        userId,
        name,
        avatarUrl: avatar(userId),
        label: "Not here",
      })),
    ...[...agents].map(([userId, name]) => ({
      kind: "agent" as const,
      userId,
      name,
      avatarUrl: null,
      label: "Not here",
    })),
  ];
  return { owner, me, availability, viewers, absent, rows };
}

export type SessionRoster = ReturnType<typeof sessionPeople>;
export type SessionFollow = ReturnType<typeof useWorkSessionFollow>;

/** useLiveSession already joins this topic. Read its collapsed, ordered snapshot once for both surfaces. */
export function useSessionPeople(
  session: WorkSession,
  prompts: readonly WorkPrompt[],
  me: string | null,
  authorized: boolean,
) {
  const connected = useRealtimeStatus() === "open";
  const availability = !connected ? "offline" : authorized ? "ready" : "checking";
  const present = usePresence(availability === "ready" ? `ws:${session.id}` : null);
  const directory = useMembers();
  const members = directory.isError || directory.isPlaceholderData ? undefined : directory.data?.members;
  return useMemo(
    () =>
      sessionPeople({
        session,
        prompts,
        me,
        members: members ?? [],
        present,
        availability,
        locale: navigator.language,
      }),
    [session, prompts, me, members, present, availability],
  );
}

export function SessionPeopleButton({
  people,
  wide,
  open,
  onOpen,
}: {
  people: SessionRoster;
  wide: boolean;
  open: boolean;
  onOpen: (trigger: HTMLElement) => void;
}) {
  const { viewers, absent } = people;
  const max = useMediaQuery("(min-width: 640px)", true) ? 4 : 2;
  const extra = viewers.length - max;
  const summary =
    people.availability === "ready"
      ? `People, ${viewers.length} watching${extra > 0 ? `, ${extra} more` : ""}`
      : "People";
  return (
    <div className="flex items-center gap-1" data-testid="session-viewers">
      <PresenceStack people={viewers} max={4} label={`${viewers.length} watching now`} className="-mx-1" />
      {absent.length > 0 ? (
        <div role="group" className="ml-1 hidden -space-x-1.5 md:flex" aria-label="Participants not here">
          {absent.slice(0, 3).map((p) => (
            <Tooltip key={p.userId} content={`${p.name} · not here`}>
              <span data-testid="session-participant-absent" data-user-id={p.userId}>
                <UserAvatar
                  name={p.name}
                  src={p.avatarUrl}
                  seed={p.userId}
                  className="size-6 ring-2 ring-background grayscale"
                />
              </span>
            </Tooltip>
          ))}
        </div>
      ) : null}
      <Tooltip content={summary}>
        <Button
          type="button"
          size="sm"
          variant={open ? "secondary" : "ghost"}
          aria-label={summary}
          data-testid="session-people-button"
          aria-expanded={open}
          aria-haspopup={wide ? undefined : "dialog"}
          onClick={(event) => onOpen(event.currentTarget)}
          className="shrink-0 px-2 max-md:size-11"
        >
          <Users aria-hidden />
          <span className="hidden xl:inline">People</span>
        </Button>
      </Tooltip>
    </div>
  );
}

export function SessionFollowAction({
  follow,
  compact = false,
}: {
  follow: SessionFollow;
  compact?: boolean;
}) {
  if (follow.following === undefined) return null;
  const label = follow.following ? "Unfollow" : "Follow";
  const action = (
    <Button
      type="button"
      size={compact ? "icon-sm" : "sm"}
      variant={compact ? "ghost" : "outline"}
      aria-label={label}
      disabled={follow.busy}
      aria-busy={follow.busy}
      onClick={follow.toggle}
      className="shrink-0 max-md:min-h-11 max-md:min-w-11"
    >
      {follow.following ? <BellOff aria-hidden /> : <Bell aria-hidden />}
      {compact ? null : label}
    </Button>
  );
  return compact ? <Tooltip content={label}>{action}</Tooltip> : action;
}

export function FollowConflict() {
  return (
    <p role="status" className="mt-1 text-xs text-muted-foreground">
      We couldn’t confirm that change. Check the follow setting and try again.
    </p>
  );
}

export function SessionPeople({ people, follow }: { people: SessionRoster; follow: SessionFollow }) {
  if (people.availability !== "ready") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {people.availability === "offline" ? "Reconnecting…" : "Checking access…"}
      </p>
    );
  }
  return (
    <div className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">
          {people.viewers.length ? `${people.viewers.length} watching now` : "No one else is here"}
        </p>
        <SessionFollowAction follow={follow} />
      </div>
      {follow.conflict ? <FollowConflict /> : null}
      <ul className="min-w-0 divide-y" aria-label="Session participants">
        {people.rows.map((person) => {
          const agent = person.kind === "agent";
          return (
            <li
              key={`${person.kind}:${person.userId}`}
              data-testid="session-person"
              data-user-id={agent ? undefined : person.userId}
              data-agent-id={agent ? person.userId : undefined}
              className="flex min-w-0 items-center gap-3 py-3"
            >
              <PrincipalAvatar
                kind={person.kind}
                name={person.name}
                avatarUrl={person.avatarUrl}
                seed={person.userId}
              />
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="font-medium">{person.name}</span>
                <div className="flex flex-wrap gap-x-2 text-muted-foreground text-xs">
                  {agent ? <span>Agent</span> : null}
                  {!agent && person.userId === people.me ? <span>You</span> : null}
                  {!agent && person.userId === people.owner.ownerId ? <span>Owner</span> : null}
                  <span data-testid="session-person-state">{person.label}</span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
