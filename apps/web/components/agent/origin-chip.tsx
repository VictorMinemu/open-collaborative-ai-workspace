"use client";

import type { MessageOrigin } from "@ocw/contracts";
import {
  CalendarClock,
  Import,
  type LucideIcon,
  SquareTerminal,
  Target,
  UserRound,
  Waypoints,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { type OriginChipIcon, originChipModel } from "./model";

/**
 * Where an unrequested bot message came from (07.23 D-07, U-8; UI-SPEC § 5.6), in the consult chip's place and with its
 * frame (4 px inner gap). A reader of the source gets a link named by its visible sentence ("From scheduled task
 * «Morning summary»"), the name emphasised; everyone else reads the kind only, as plain text ("From a scheduled task").
 * A message that arrived live shows the kind until the per-viewer name arrives, then swaps the words in the same frame.
 * Below 1024 the link reaches 44 px through an `after:` box, so the message never grows. `botId` is the message's author
 * (07.26 D-37): an import chip links to that agent's Import page.
 */

const ICONS: Record<OriginChipIcon, LucideIcon> = {
  CalendarClock,
  Workflow,
  Target,
  SquareTerminal,
  Waypoints,
  UserRound,
  Import,
};

const FRAME =
  "mb-1 flex w-fit max-w-full items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-muted-foreground text-xs leading-5 dark:bg-white/[0.04]";

export function OriginChip({
  origin,
  taskHref,
  botId,
}: {
  origin: MessageOrigin;
  taskHref?: string | null;
  botId?: string | null;
}) {
  const model = originChipModel(origin, { taskHref: taskHref ?? null, botId: botId ?? null });
  if (!model) return null;
  const Icon = ICONS[model.icon];
  const words = model.name ? (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      {model.prefix} «<span className="font-medium text-foreground">{model.name}</span>»
    </span>
  ) : (
    <span className="min-w-0 [overflow-wrap:anywhere]">{model.text}</span>
  );
  const attrs = {
    "data-testid": "origin-chip",
    "data-kind": origin.kind,
    "data-readable": String(model.readable),
  };
  if (model.href) {
    return (
      <Link
        href={model.href}
        {...attrs}
        className={cn(
          FRAME,
          "relative outline-none transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-3",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        {words}
      </Link>
    );
  }
  return (
    <p {...attrs} className={FRAME}>
      <Icon aria-hidden className="size-3.5 shrink-0" />
      {words}
    </p>
  );
}
