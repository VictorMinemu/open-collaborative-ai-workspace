"use client";

import type {
  AgentCardSkillSuggestion,
  AgentCardStatus,
  SkillSuggestionActionRequest,
  SkillSuggestionItemKey,
} from "@ocw/contracts";
import { ArrowRight, Check, Download, Package, Puzzle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { useSkillSuggestionAction } from "@/lib/card-queries";
import { STORE_REFUSAL_SENTENCES } from "@/lib/skills-model";

/**
 * The skill suggestion card's body (07.45 D-25, D-26): up to three catalog skills or packs the person's agent found for
 * her, each with the agent's one line (untrusted text, never Markdown or a link), its live state for this reader, and
 * for the asker alone Install (or Install pack) and Not now. Every act goes through
 * `POST /cards/:messageId/skill-suggestion` with only the item's key and the act; the server decides, and its per-viewer
 * view, read again after every act (`refreshCard`), sets each item's state. Nothing here is optimistic.
 */

type Item = AgentCardSkillSuggestion["items"][number];
export type SkillSuggestionAction = SkillSuggestionActionRequest["action"];

const OFFLINE = "You're offline. Try again when you're back online.";
const OUT_OF_DATE = "This suggestion is out of date.";
/** One action: full width below 640, 44 px below 1024 (the card actions at 390). */
const ACTION = "max-sm:flex-1 max-lg:h-11";

/** The pill of the card frame: Suggested while the asker can still act on an item, Done when nothing is left. */
export function skillSuggestionPillOf(view: Pick<AgentCardSkillSuggestion, "items" | "viewerIsAsker">): {
  status: AgentCardStatus;
  label: string;
} {
  if (view.viewerIsAsker && view.items.length > 0 && view.items.every((i) => i.state !== "installable")) {
    return { status: "succeeded", label: "Done" };
  }
  return { status: "info", label: "Suggested" };
}

/** A refused act in fixed words: the install cap (with the free slots a pack needs), out of date, offline. */
export function skillSuggestionErrorText(err: unknown): string {
  if (isApiError(err) && err.isNetwork) return OFFLINE;
  if (isApiError(err) && err.code === "card_not_decidable") return OUT_OF_DATE;
  if (isApiError(err) && err.code === "not_card_asker")
    return "Only the person who asked can act on this card.";
  if (isApiError(err) && err.code === "skill_install_cap") {
    const d = (err.details ?? {}) as { freeSlots?: unknown; needed?: unknown };
    if (typeof d.freeSlots === "number" && typeof d.needed === "number" && d.freeSlots > 0) {
      return `This pack needs ${d.needed} free slots and you have ${d.freeSlots}. Uninstall some skills first.`;
    }
    return STORE_REFUSAL_SENTENCES.skill_install_cap;
  }
  return errorMessage(err);
}

const pageOf = (item: Item) =>
  item.kind === "skill" ? `/skills/${item.skillId}` : `/skills/packs/${item.packId}`;

function StateLine({ item }: { item: Item }) {
  switch (item.state) {
    case "installed":
      return (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="success" data-testid="skill-suggestion-state" data-state="installed">
            <Check aria-hidden /> Installed
          </Badge>
          <Link
            href={pageOf(item)}
            className="inline-flex items-center gap-1 text-primary text-xs underline-offset-4 hover:underline"
          >
            {item.kind === "pack" ? "Open pack" : "Open skill"}
            <ArrowRight aria-hidden className="size-3" />
          </Link>
        </div>
      );
    case "dismissed":
      return (
        <Badge variant="outline" data-testid="skill-suggestion-state" data-state="dismissed">
          Dismissed
        </Badge>
      );
    case "gone":
      return (
        <p data-testid="skill-suggestion-state" data-state="gone" className="text-muted-foreground text-xs">
          No longer available
        </p>
      );
    default:
      return null;
  }
}

/**
 * Pure body: the items, each with its state or its two acts. `busyKey` is the item whose act is on its way (every act
 * waits while one is); `error` is the last refusal, shown under its item.
 */
export function SkillSuggestionBody({
  view,
  busyKey,
  error,
  onDecide,
}: {
  view: AgentCardSkillSuggestion;
  busyKey: SkillSuggestionItemKey | null;
  error: { itemKey: SkillSuggestionItemKey; text: string } | null;
  onDecide: (itemKey: SkillSuggestionItemKey, action: SkillSuggestionAction) => void;
}) {
  const anyOpen = view.items.some((i) => i.state === "installable");
  return (
    <div data-testid="skill-suggestion" className="min-w-0">
      <ul className="grid min-w-0 gap-2 px-3.5 pb-3.5">
        {view.items.map((item) => {
          const Icon = item.kind === "pack" ? Package : Puzzle;
          const acting = view.viewerIsAsker && item.state === "installable";
          const busy = busyKey === item.itemKey;
          return (
            <li
              key={item.itemKey}
              data-testid="skill-suggestion-item"
              data-kind={item.kind}
              data-state={item.state}
              className="grid min-w-0 gap-1.5 rounded-lg border border-border/70 bg-background/60 p-3"
            >
              <div className="flex min-w-0 items-start gap-2">
                <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <p className="break-words font-medium text-sm leading-5">{item.title}</p>
                  {item.kind === "pack" ? (
                    <p className="text-muted-foreground text-xs">
                      {`Pack · ${item.skillCount} ${item.skillCount === 1 ? "skill" : "skills"}`}
                    </p>
                  ) : null}
                </div>
              </div>
              {item.reason ? (
                <UntrustedText
                  text={item.reason}
                  clampLines={2}
                  className="text-[13px] text-foreground/80 leading-5"
                />
              ) : null}
              {acting ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    data-testid="skill-suggestion-install"
                    disabled={busyKey !== null}
                    onClick={() => onDecide(item.itemKey, "install")}
                    className={ACTION}
                  >
                    {busy ? <Spinner /> : <Download aria-hidden />}
                    {item.kind === "pack" ? "Install pack" : "Install"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="skill-suggestion-dismiss"
                    disabled={busyKey !== null}
                    onClick={() => onDecide(item.itemKey, "dismiss")}
                    className={ACTION}
                  >
                    Not now
                  </Button>
                </div>
              ) : (
                <StateLine item={item} />
              )}
              {error?.itemKey === item.itemKey ? (
                <p data-testid="skill-suggestion-error" role="alert" className="text-destructive text-xs">
                  {error.text}
                </p>
              ) : null}
            </li>
          );
        })}
        {!view.viewerIsAsker && anyOpen ? (
          <li className="list-none">
            <p className="text-muted-foreground text-xs">
              Only the person who asked can install these from here.
            </p>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/** The wired card: the body plus its one mutation; the card view is read again after every act, refused or not. */
export function SkillSuggestionCard({
  messageId,
  view,
}: {
  messageId: string;
  view: AgentCardSkillSuggestion;
}) {
  const decide = useSkillSuggestionAction(messageId);
  const [busyKey, setBusyKey] = useState<SkillSuggestionItemKey | null>(null);
  const [error, setError] = useState<{ itemKey: SkillSuggestionItemKey; text: string } | null>(null);
  return (
    <SkillSuggestionBody
      view={view}
      busyKey={busyKey}
      error={error}
      onDecide={(itemKey, action) => {
        setBusyKey(itemKey);
        setError(null);
        decide.mutate(
          { itemKey, action },
          {
            onError: (err) => setError({ itemKey, text: skillSuggestionErrorText(err) }),
            onSettled: () => setBusyKey(null),
          },
        );
      }}
    />
  );
}
