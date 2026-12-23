"use client";

import { Menu } from "@base-ui/react/menu";
import type { CreatePersonalBotResponse, PersonalAgent } from "@ocw/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Import, Plus, Settings2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { BotSettingsSheet } from "@/components/bots/bot-settings-sheet";
import { ConversationBadge } from "@/components/chat/conversation-badge";
import { PrivateAgentAvatar } from "@/components/chat/principal-avatar";
import {
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { moveSurfaceFocus, useSheetSurface } from "@/components/work-zone/control-surface";
import { agentKeys } from "@/lib/agent-queries";
import { errorMessage } from "@/lib/api";
import { useCreatePersonalBot } from "@/lib/bots-queries";
import { queryKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { AgentColorDot } from "./agent-color-dot";
import { agentChatPath, agentPath, importPath } from "./model";

/**
 * The agent switcher (07.23 D-08, AGS-07; UI-SPEC § 3.1-3.2): the left of the Agent band. The button shows the current
 * agent's avatar with its colour dot and its name; the menu lists the person's personal agents by name (colour dot,
 * unread pill, "Turned off"), then New agent (only under the cap and when permitted), Agent settings and, at the cap,
 * the note that explains why New agent is absent. A dropdown from 640 up, a bottom sheet below (the `AiChatMenu` look).
 * 07.26 (D-18, UI-SPEC R19): "Import from another assistant" after Agent settings opens the current agent's Import page.
 *
 * The web decides nothing: `canCreate` and `max` come from `GET /agents/personal`, and `createPersonalBot` enforces the
 * cap and the permission again under its lock (T-07.23-22-02). The colour only marks, the name always says (A2).
 */

type SwitcherAgent = Pick<PersonalAgent, "id" | "name" | "avatarUrl" | "color" | "status" | "unreadChats">;

/** One agent as both surfaces render it. */
export type SwitcherOption = {
  id: string;
  name: string;
  avatarUrl: string | null;
  color: PersonalAgent["color"];
  checked: boolean;
  /** Chats with something unread, as the pill shows it (0 = no pill). */
  unread: number;
  off: boolean;
  /** The option's accessible name: "{name}{, n unread chats}{, turned off}". */
  label: string;
};

/** The trigger's accessible name (UI-SPEC § 3.1). */
export function switcherLabel(name: string): string {
  return `Agent: ${name}. Switch agent`;
}

const byName = new Intl.Collator(undefined, { sensitivity: "base" });

/**
 * The menu's agents, by name (the API's order, kept stable here), the current one checked. The current agent's pill is
 * left out when its open chat is the only unread one: that chat is being read right now (UI-SPEC § 3.2).
 */
export function switcherOptions(
  agents: readonly SwitcherAgent[],
  currentId: string,
  openChatUnread = false,
): SwitcherOption[] {
  return [...agents]
    .sort((a, b) => byName.compare(a.name, b.name))
    .map((a) => {
      const checked = a.id === currentId;
      const unread = checked && openChatUnread && a.unreadChats <= 1 ? 0 : a.unreadChats;
      const off = a.status === "disabled";
      const label = `${a.name}${unread > 0 ? `, ${unread} unread ${unread === 1 ? "chat" : "chats"}` : ""}${
        off ? ", turned off" : ""
      }`;
      return { id: a.id, name: a.name, avatarUrl: a.avatarUrl, color: a.color, checked, unread, off, label };
    });
}

/**
 * Why New agent is absent, only when the person holds agents and has reached the cap. When `bot.create_personal` is
 * denied below the cap there is nothing to explain beyond the absent row (N2).
 */
export function capNote({
  max,
  count,
  canCreate,
}: {
  max: number;
  count: number;
  canCreate: boolean;
}): string | null {
  if (canCreate || count === 0 || count < max) return null;
  return max === 1 ? "You can have 1 agent." : `You can have up to ${max} agents.`;
}

/** Where picking an agent goes: its own page, or nowhere when it is the current one (the open chat stays). */
export function switchHref(pickedId: string, currentId: string): string | null {
  return pickedId === currentId ? null : agentPath(pickedId);
}

/**
 * A new agent exists: refresh the switcher data and `/me` (the section resolves the agent from the list), then say so
 * and open its first chat (UI-SPEC § 3.2, the same steps as the empty state's Create your agent).
 */
export async function agentCreated(
  qc: QueryClient,
  router: { push: (href: string) => void },
  res: Pick<CreatePersonalBotResponse, "dmId"> & {
    agent: Pick<CreatePersonalBotResponse["agent"], "id" | "name">;
  },
): Promise<void> {
  await Promise.all([
    qc.refetchQueries({ queryKey: agentKeys.personal }),
    qc.invalidateQueries({ queryKey: queryKeys.me }),
  ]);
  toast.success(`${res.agent.name} is ready`);
  router.push(agentChatPath(res.agent.id, res.dmId));
}

export function AgentSwitcher({
  agents,
  current,
  max,
  canCreate,
  openChatUnread = false,
}: {
  agents: readonly SwitcherAgent[];
  current: SwitcherAgent;
  max: number;
  canCreate: boolean;
  /** The open chat of the current agent has something unread (it is being read). */
  openChatUnread?: boolean;
}) {
  const sheet = useSheetSurface();
  const router = useRouter();
  const qc = useQueryClient();
  const create = useCreatePersonalBot();
  const [open, setOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // The current agent is always listed, even before the list has loaded.
  const all = agents.some((a) => a.id === current.id) ? agents : [current, ...agents];
  const options = switcherOptions(all, current.id, openChatUnread);
  const note = capNote({ max, count: all.length, canCreate });

  const pick = (id: string) => {
    setOpen(false);
    const href = switchHref(id, current.id);
    if (href) router.push(href);
  };
  const newAgent = () => {
    if (create.isPending) return;
    create.mutate(
      {},
      {
        onSuccess: async (res) => {
          await agentCreated(qc, router, res);
          setOpen(false);
        },
        onError: (err) => {
          // A cap or permission refusal changes what the menu offers: refresh it, and say why.
          void qc.invalidateQueries({ queryKey: agentKeys.personal });
          toast.error("Couldn't create your agent. Try again.", { description: errorMessage(err) });
        },
      },
    );
  };
  const openSettings = () => {
    setOpen(false);
    setSettingsOpen(true);
  };
  const openImport = () => {
    setOpen(false);
    router.push(importPath(current.id));
  };

  const trigger = (
    <button
      type="button"
      data-testid="agent-switcher"
      aria-label={switcherLabel(current.name)}
      onFocus={(event) => {
        // Restoring menu focus can leave the top of the enlarged button clipped.
        event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }}
      className="@container/switcher flex h-9 min-w-0 max-w-[13rem] flex-1 scroll-my-1 items-center gap-1.5 rounded-md px-1.5 text-left motion-reduce:transition-none max-lg:h-11 max-lg:min-h-11 outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:bg-accent"
    >
      <AgentMark agent={current} ring="ring-sidebar" className="@max-[7.25rem]/switcher:hidden" />
      <span
        className="line-clamp-2 min-w-0 font-semibold text-[16px] tracking-tight leading-5 [overflow-wrap:anywhere] lg:leading-[1.125rem] @max-[9rem]/switcher:text-sm"
        data-testid="agent-name"
      >
        {current.name}
      </span>
      <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );

  const settings = (
    <BotSettingsSheet agentId={current.id} open={settingsOpen} onOpenChange={setSettingsOpen} />
  );

  if (sheet) {
    return (
      <>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger render={trigger} />
          <SheetContent
            side="bottom"
            data-testid="agent-switcher-menu"
            data-surface="sheet"
            initialFocus={false}
            onKeyDown={moveSurfaceFocus}
            className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          >
            <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden />
            <SheetTitle className="truncate px-5 pt-3 pr-12 pb-2 text-[15px]">Your agents</SheetTitle>
            <AgentSwitcherSheetBody
              options={options}
              canCreate={canCreate}
              creating={create.isPending}
              note={note}
              onPick={pick}
              onNewAgent={newAgent}
              onSettings={openSettings}
              onImport={openImport}
            />
          </SheetContent>
        </Sheet>
        {settings}
      </>
    );
  }

  return (
    <>
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger render={trigger} />
        <DropdownMenuContent align="start" data-testid="agent-switcher-menu" className="w-72">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2 pt-2 pb-1 font-semibold text-[11.5px] uppercase tracking-wider">
              Your agents
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup value={current.id} onValueChange={(value) => pick(String(value))}>
              {options.map((o) => (
                <DropdownMenuRadioItem
                  key={o.id}
                  value={o.id}
                  closeOnClick
                  label={o.name}
                  aria-label={o.label}
                  data-testid="agent-option"
                  data-agent-id={o.id}
                  className="max-lg:min-h-11"
                >
                  <AgentOptionContent option={o} ring="ring-popover" />
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          {canCreate ? (
            <DropdownMenuItem
              data-testid="agent-new-agent"
              closeOnClick={false}
              aria-busy={create.isPending || undefined}
              onClick={newAgent}
              className="max-lg:min-h-11"
            >
              {create.isPending ? <Spinner /> : <Plus />}
              {create.isPending ? "Creating…" : "New agent"}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem data-testid="agent-settings" onClick={openSettings} className="max-lg:min-h-11">
            <Settings2 />
            Agent settings
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="agent-menu-import" onClick={openImport} className="max-lg:min-h-11">
            <Import />
            Import from another assistant
          </DropdownMenuItem>
          {note ? (
            <p className="px-2 pt-1 pb-1.5 text-[12px] text-muted-foreground leading-4">{note}</p>
          ) : null}
        </DropdownMenuContent>
      </Menu.Root>
      {settings}
    </>
  );
}

/** The switcher's rows in the phone sheet (UI-SPEC § 3.2): 48 px rows, arrow keys through `moveSurfaceFocus`. */
export function AgentSwitcherSheetBody({
  options,
  canCreate,
  creating,
  note,
  onPick,
  onNewAgent,
  onSettings,
  onImport,
}: {
  options: readonly SwitcherOption[];
  canCreate: boolean;
  creating: boolean;
  note: string | null;
  onPick: (id: string) => void;
  onNewAgent: () => void;
  onSettings: () => void;
  /** Opens the current agent's Import page (07.26 R19); absent = no row. */
  onImport?: () => void;
}) {
  return (
    <div className="grid gap-0.5 px-2">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          data-surface-item
          data-testid="agent-option"
          data-agent-id={o.id}
          aria-label={o.label}
          aria-current={o.checked ? "true" : undefined}
          onClick={() => onPick(o.id)}
          className={cn(sheetRowClass, o.checked && "bg-accent/60")}
        >
          <AgentOptionContent option={o} ring="ring-background" />
          <span className="flex size-[18px] shrink-0 items-center justify-center">
            {o.checked ? <Check className="text-foreground" /> : null}
          </span>
        </button>
      ))}
      <div className="-mx-2 my-1 h-px bg-border" aria-hidden />
      {canCreate ? (
        <button
          type="button"
          data-surface-item
          data-testid="agent-new-agent"
          aria-busy={creating || undefined}
          onClick={onNewAgent}
          className={sheetRowClass}
        >
          {creating ? <Spinner /> : <Plus />}
          {creating ? "Creating…" : "New agent"}
        </button>
      ) : null}
      <button
        type="button"
        data-surface-item
        data-testid="agent-settings"
        onClick={onSettings}
        className={sheetRowClass}
      >
        <Settings2 />
        Agent settings
      </button>
      {onImport ? (
        <button
          type="button"
          data-surface-item
          data-testid="agent-menu-import"
          onClick={onImport}
          className={sheetRowClass}
        >
          <Import />
          Import from another assistant
        </button>
      ) : null}
      {note ? <p className="px-3 pt-1 pb-2 text-[12px] text-muted-foreground leading-4">{note}</p> : null}
    </div>
  );
}

const sheetRowClass =
  "flex h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-[15px] outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground";

/** An agent's row content: avatar with its colour dot, the name (and "Turned off"), the unread pill. */
function AgentOptionContent({ option, ring }: { option: SwitcherOption; ring: string }) {
  return (
    <>
      <AgentMark agent={option} ring={ring} />
      <span className="grid min-w-0 flex-1 leading-5">
        <span className="truncate">{option.name}</span>
        {option.off ? <span className="text-[12px] text-muted-foreground leading-4">Turned off</span> : null}
      </span>
      {option.unread > 0 ? (
        <ConversationBadge level="default" muted={false} unreadCount={option.unread} mentionCount={0} />
      ) : null}
    </>
  );
}

/**
 * The agent's avatar (28 px) with its colour dot on the bottom-right. The dot's ring is the surface it sits on, so it
 * reads as cut out of the avatar.
 */
function AgentMark({
  agent,
  ring,
  className,
}: {
  agent: Pick<SwitcherAgent, "id" | "name" | "avatarUrl" | "color">;
  ring: string;
  className?: string;
}) {
  return (
    <span className={cn("relative inline-flex shrink-0", className)} aria-hidden>
      <PrivateAgentAvatar
        name={agent.name}
        avatarUrl={agent.avatarUrl}
        seed={agent.id}
        className="size-7 text-[14px]"
      />
      <AgentColorDot color={agent.color} className={cn("absolute -right-0.5 -bottom-0.5 ring-2", ring)} />
    </span>
  );
}
