"use client";

import { type Agent, type AgentStatus, type ModelProviderKind, modelLabel } from "@ocw/contracts";
import { Cpu, Globe } from "lucide-react";
import { useState } from "react";
import { UNIT_KIND_ICON, UNIT_KIND_LABEL } from "@/components/members/unit-chip";
import { toneFor } from "@/components/ui/avatar";
import { Tooltip } from "@/components/ui/tooltip";
import { cn, initials } from "@/lib/utils";

const isUrl = (v: string) => /^https?:\/\//.test(v);

/** Bot avatar: emoji on a soft tile, an image, or initials. Rounded square (people are round). */
export function BotAvatar({
  name,
  avatar,
  seed,
  size = "md",
  className,
}: {
  name: string;
  avatar: string | null | undefined;
  seed?: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const box = {
    sm: "size-7 rounded-lg text-sm",
    md: "size-11 rounded-xl text-[22px]",
    lg: "size-14 rounded-2xl text-[28px]",
  }[size];
  const [failed, setFailed] = useState<string | null>(null);
  const image = avatar && isUrl(avatar) ? avatar : null;
  if (image && image !== failed) {
    return (
      // biome-ignore lint/performance/noImgElement: arbitrary remote avatar URLs, no Next image config
      <img
        src={image}
        referrerPolicy="no-referrer"
        onError={() => setFailed(image)}
        alt=""
        className={cn("shrink-0 border object-cover", box, className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 select-none items-center justify-center border border-black/5 font-semibold dark:border-white/10",
        avatar && !image ? "bg-gradient-to-br from-muted to-muted/40" : toneFor(seed ?? name),
        box,
        (!avatar || image) && { sm: "text-[11px]", md: "text-sm", lg: "text-base" }[size],
        className,
      )}
    >
      {(!image && avatar) || initials(name)}
    </span>
  );
}

const STATUS: Record<AgentStatus, { label: string; dot: string; text: string; ring: string }> = {
  provisioning: {
    label: "Provisioning",
    dot: "bg-warning animate-pulse",
    text: "text-amber-800 dark:text-amber-300",
    ring: "bg-warning/10 border-warning/25",
  },
  // 07.23-33: the label uses the green text tone (the fill measured 2.7:1 on its own tint in light mode).
  ready: {
    label: "Ready",
    dot: "bg-success",
    text: "text-success-text",
    ring: "bg-success/10 border-success/25",
  },
  error: {
    label: "Error",
    dot: "bg-destructive",
    text: "text-destructive",
    ring: "bg-destructive/10 border-destructive/25",
  },
  disabled: {
    label: "Disabled",
    dot: "bg-muted-foreground/50",
    text: "text-muted-foreground",
    ring: "bg-muted border-border",
  },
};

export function StatusChip({
  status,
  message,
  className,
}: {
  status: AgentStatus;
  message?: string | null;
  className?: string;
}) {
  const s = STATUS[status];
  const chip = (
    <span
      data-testid="bot-status"
      data-status={status}
      className={cn(
        "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 font-medium text-[11.5px]",
        s.ring,
        s.text,
        className,
      )}
    >
      <span className={cn("size-1.5 rounded-full", s.dot)} />
      {s.label}
    </span>
  );
  if (status === "error" && message) return <Tooltip content={message}>{chip}</Tooltip>;
  return chip;
}

export function ModelChip({
  provider,
  modelId,
  className,
}: {
  provider: ModelProviderKind;
  modelId: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-6 min-w-0 items-center gap-1 rounded-full border bg-background px-2 text-[11.5px] text-muted-foreground",
        className,
      )}
    >
      <Cpu className="size-3 shrink-0" />
      <span className="truncate">{modelLabel(provider, modelId)}</span>
    </span>
  );
}

/**
 * What the caller may do with one bot, from the API's per-bot `viewerCan` (never the org-wide role). Profile edits
 * need `bot.configure` (a personal bot's owner; on a shared persona its owner, admins and leads of its unit path).
 * Governance (enable, delete): a personal bot's owner or an admin (`bot.manage`, without seeing inside); an
 * organization persona `bot.manage`; a unit persona `bot.manage_unit` (admins and its unit leads, AGENT-01).
 */
export function botAbilities(agent: Agent): { edit: boolean; govern: boolean } {
  const can = new Set(agent.viewerCan ?? []);
  const edit = can.has("bot.configure");
  if (agent.scope === "personal") return { edit, govern: edit || can.has("bot.manage") };
  return { edit, govern: agent.unitId ? can.has("bot.manage_unit") : can.has("bot.manage") };
}

/** Scope of a shared persona: "Organization" or "<Kind> · <unit name>" (AGENT-01); nothing for personal bots. */
export function ScopeBadge({ agent, className }: { agent: Agent; className?: string }) {
  if (agent.scope === "personal") return null;
  const unit = agent.unit ?? null;
  const Icon = unit ? UNIT_KIND_ICON[unit.kind] : Globe;
  const label = unit ? `${UNIT_KIND_LABEL[unit.kind]} · ${unit.name}` : "Organization";
  return (
    <span
      data-testid="bot-scope"
      data-scope={unit?.kind ?? "organization"}
      title={label}
      className={cn(
        "inline-flex h-5 min-w-0 max-w-full shrink items-center gap-1 rounded-full border bg-background px-1.5 text-[11px] text-muted-foreground",
        className,
      )}
    >
      <Icon className="size-2.5 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </span>
  );
}
