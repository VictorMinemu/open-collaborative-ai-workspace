"use client";

import type { PersonalAgent } from "@ocw/contracts";
import { ArrowUpRight, Check, ChevronDown, SquarePen, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Button, buttonVariants } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { moveSurfaceFocus } from "@/components/work-zone/control-surface";
import { cn } from "@/lib/utils";

export type QuickAgent = Pick<PersonalAgent, "id" | "name" | "avatarUrl" | "status">;
interface PickerProps {
  agents: readonly QuickAgent[];
  agent: QuickAgent;
  onPick: (id: string) => void;
}
function Tile({ agent }: { agent: QuickAgent }) {
  return (
    <PrincipalAvatar
      kind="agent"
      seed={agent.id}
      name={agent.name}
      avatarUrl={agent.avatarUrl}
      compact
      className="size-6 shrink-0 text-[13px]"
    />
  );
}
export function QuickAgentOptions({ agents, agent, onPick }: PickerProps) {
  return (
    <div role="listbox" aria-label="Personal agents" onKeyDown={moveSurfaceFocus}>
      {agents.map((a) => (
        <button
          key={a.id}
          type="button"
          role="option"
          data-surface-item
          data-testid="quick-agent-option"
          aria-selected={a.id === agent.id}
          aria-disabled={a.status === "disabled"}
          className="flex min-h-9 max-lg:min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-disabled:text-muted-foreground aria-selected:bg-muted"
          onClick={() => {
            if (a.status !== "disabled") onPick(a.id);
          }}
        >
          <Tile agent={a} />
          <span className="min-w-0 flex-1 truncate">{a.name}</span>
          {a.status === "disabled" ? (
            <span className="text-xs">Turned off</span>
          ) : a.id === agent.id ? (
            <Check aria-hidden className="size-4" />
          ) : null}
        </button>
      ))}
    </div>
  );
}
export function QuickAgentPicker({ agent, onPick, agents }: PickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="quick-agent-picker"
        aria-label={`Personal agent, ${agent.name}`}
        className="flex h-8 max-lg:h-11 min-w-0 items-center gap-1.5 rounded-lg px-1 font-medium text-[13px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring [-webkit-app-region:no-drag]"
      >
        <Tile agent={agent} />
        <span className="min-w-0 truncate">{agent.name}</span>
        <ChevronDown className="size-3.5 shrink-0" aria-hidden />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Choose a personal agent"
        className="max-h-[min(var(--available-height),16rem)] w-60 overflow-y-auto p-1"
      >
        <QuickAgentOptions
          agent={agent}
          agents={agents}
          onPick={(id) => {
            setOpen(false);
            if (agent.id !== id) onPick(id);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
const ICON =
  "inline-flex shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
export function QuickChatHeader({
  chat,
  onNew,
  onOpen,
  onHide,
  ...picker
}: PickerProps & {
  chat: { id: string; title: string } | null;
  onNew: () => void;
  onOpen?: () => void;
  onHide?: () => void;
}) {
  const button = cn(ICON, onHide ? "size-8" : "size-8 max-lg:size-11");
  return (
    <header className="flex h-10 max-lg:h-11 shrink-0 items-center gap-2 px-2 [-webkit-app-region:drag]">
      <QuickAgentPicker {...picker} />
      <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">{chat?.title}</span>
      <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
        {chat ? (
          <>
            <button
              type="button"
              data-testid="quick-chat-new"
              className={button}
              aria-label="New"
              title="New"
              onClick={onNew}
            >
              <SquarePen className="size-4" aria-hidden />
            </button>
            {onOpen ? (
              <Button variant="ghost" size="sm" data-testid="quick-chat-open-in-app" onClick={onOpen}>
                <ArrowUpRight aria-hidden /> Open in app
              </Button>
            ) : (
              <Link
                className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "max-lg:h-11")}
                data-testid="quick-chat-open-in-app"
                href={`/agent/c/${chat.id}`}
              >
                <ArrowUpRight aria-hidden />
                Open in app
              </Link>
            )}
          </>
        ) : null}
        {onHide ? (
          <button
            type="button"
            data-testid="quick-chat-hide"
            className={button}
            aria-label="Hide"
            title="Hide"
            onClick={onHide}
          >
            <X aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
    </header>
  );
}

const copy = {
  empty: "You have no personal agent yet",
  "signed-out": "Sign in again in the app to use quick chat.",
  off: "The Agent section is turned off for you.",
  error: "Couldn't reach your workspace.",
};
export function QuickChatStateView({ state, retry }: { state: keyof typeof copy; retry?: () => void }) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-3 text-center"
      data-testid={state === "error" ? "quick-chat-error" : "quick-chat-empty"}
    >
      <h1 className="font-semibold text-[14px]">{copy[state]}</h1>
      {state === "empty" ? (
        <p className="text-[13px] text-muted-foreground">Create one in the app, then chat with it here.</p>
      ) : null}
      {state === "error" ? (
        <Button variant="outline" size="sm" className="max-lg:h-11" onClick={retry}>
          Try again
        </Button>
      ) : (
        <a
          href="/agent"
          className={cn(buttonVariants({ size: "sm" }), "max-lg:h-11")}
          data-testid="quick-chat-open-in-app"
        >
          Open in app
        </a>
      )}
    </div>
  );
}
