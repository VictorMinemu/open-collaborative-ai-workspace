"use client";

import { ArrowRight } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import type { AgentEmptyCase } from "@/components/agent/model";
import type { Say } from "@/components/agent/today/language";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

/**
 * Phase 33 (D-01, UI-SPEC § 1): the onboarding hero that Today renders in place of the no-agent prompt. One clear
 * action creates the Alter and opens its chat, with the expectations stated up front; "Ahora no" only collapses it.
 * Props only: the panel reads the viewer's first name and the case, never anything about other members, and every
 * word goes through `say` so the language follows the person's (O4). The API decides and audits every create.
 */

/** Where the create stands: idle, the call in flight, a refused-for-now failure, or no network. */
export type HeroStatus = "idle" | "creating" | "failed" | "offline";

/**
 * AgentHome → Today (plan 07): the case, the create's status and the one `start`, which speaks the person's language.
 * `refused`: the case comes from a create the API just refused (WR-07), so the sentence is announced and the heading
 * takes the focus the unmounted button had.
 */
export type NoAgent = {
  case: AgentEmptyCase;
  status: HeroStatus;
  start: (say: Say) => void;
  refused?: boolean;
};

/** The 44 px static mark that stands where the agent avatar sits once an agent exists. Decorative, never animated. */
export function FogOrb() {
  return (
    <span
      aria-hidden="true"
      className="ocw-fog-orb size-11 shrink-0 rounded-full ring-1 ring-white/60 dark:ring-white/10"
    />
  );
}

const GREETING =
  "text-[26px] leading-tight font-semibold tracking-tight text-balance wrap-anywhere sm:text-[32px]";
/**
 * The entrance: opacity only, on the fog's own `ocw-fog-in` keyframe (IN-04). tw-animate-css's `animate-in` also
 * animates `filter: blur`, which this surface never uses. Without motion it simply shows.
 */
const ENTER = "motion-safe:animate-[ocw-fog-in_500ms_ease-out_both]";
const ENTER_LATE = "motion-safe:animate-[ocw-fog-in_500ms_ease-out_100ms_both]";

/** The sentence a blocked case shows instead of the action (Copywriting Contract, Hero rows). */
function blockedSentence(say: Say, which: Exclude<AgentEmptyCase, "create">) {
  switch (which) {
    case "cap":
      return say(
        "Tu organización ha llegado al límite de agentes personales. Pide a un administrador que lo amplíe.",
        "Your organization has reached its limit of personal agents. Ask an admin to raise it.",
      );
    case "denied":
      return say(
        "Los agentes personales están desactivados para ti. Pide acceso a un administrador si lo necesitas.",
        "Personal agents are turned off for you. Ask an admin if you need one.",
      );
    case "off":
      return say(
        "Tu organización no usa agentes personales.",
        "Your organization doesn't use personal agents.",
      );
  }
}

/** The line under the action while creating (`status`) or after a failure (`alert`); nothing when idle. */
function StatusLine({ say, status }: { say: Say; status: HeroStatus }) {
  if (status === "creating")
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {say("Preparando tu Alter…", "Setting up your Alter…")}
      </p>
    );
  if (status === "failed" || status === "offline")
    return (
      <p role="alert" className="text-sm text-destructive">
        {status === "offline"
          ? say(
              "Estás sin conexión. Inténtalo cuando vuelvas a tenerla.",
              "You're offline. Try again when you're back online.",
            )
          : say(
              "No he podido preparar tu Alter. Inténtalo de nuevo.",
              "Couldn't set up your Alter. Try again.",
            )}
      </p>
    );
  return null;
}

export type OnboardingPanelProps = {
  say: Say;
  /** The viewer's own first name; empty greets without a name. */
  first: string;
  noAgent: NoAgent;
  /** "Ahora no" was pressed in the last 7 days: show the compact form. */
  collapsed?: boolean;
  /** Today shows an open team request: it keeps first place and the hero follows it, compact. */
  hasRequest?: boolean;
  /** "Ahora no": the caller remembers it and collapses; nothing is sent or created. */
  onLater?: () => void;
  /** The compact link, so the caller can move the focus to it after "Ahora no". */
  compactRef?: Ref<HTMLButtonElement>;
  /** Today's existing blocks (inbox status, request detail, links, the dialogue log), inside the panel. */
  children?: ReactNode;
};

/** The fog panel with the hero and, after it, Today's existing blocks (UI-SPEC § 1.2-1.4). */
export function OnboardingPanel({
  say,
  first,
  noAgent,
  collapsed = false,
  hasRequest = false,
  onLater,
  compactRef,
  children,
}: OnboardingPanelProps) {
  const which = noAgent.case;
  const refused = which !== "create" && !!noAgent.refused;
  const heading = useRef<HTMLHeadingElement>(null);
  // WR-07: the pressed button unmounts when the create is refused; the focus lands on the heading, not on <body>.
  useEffect(() => {
    if (refused) heading.current?.focus();
  }, [refused]);
  const name = first.trim();
  const creating = noAgent.status === "creating";
  const start = () => noAgent.start(say);
  // An open team request keeps first place; "Ahora no" keeps the hero to one quiet line for a week (§ 1.3).
  const compact = which === "create" && (hasRequest || collapsed);
  const full = which === "create" && !compact;

  const compactAction = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="text-sm text-muted-foreground">
          {hasRequest
            ? say(
                "También puedo preparar tu Alter, en unos 10 minutos.",
                "I can also set up your Alter, in about 10 minutes.",
              )
            : say(
                "Cuando quieras, preparo tu Alter en unos 10 minutos.",
                "Whenever you like, I'll set up your Alter in about 10 minutes.",
              )}
        </p>
        <Button
          ref={compactRef}
          variant="link"
          disabled={creating}
          focusableWhenDisabled
          onClick={start}
          data-testid="onboarding-start-compact"
          // px-0: the default size's px-4 would indent the link under the sentence when it wraps (gap-x-3 spaces it).
          className="px-0 max-lg:h-11"
        >
          {say("Preparar mi Alter", "Set up my Alter")}
        </Button>
      </div>
      <StatusLine say={say} status={noAgent.status} />
    </div>
  );

  return (
    <section
      aria-label={say("Preparar tu Alter", "Set up your Alter")}
      data-testid="onboarding-hero"
      data-case={which}
    >
      <div
        data-testid="onboarding-panel"
        className={`rounded-3xl border border-white/60 bg-(--fog-panel) p-4 shadow-(--shadow-raised) sm:p-6 lg:p-8 dark:border-white/10 ${ENTER}`}
      >
        <div className="flex flex-col gap-6">
          <div className="flex min-w-0 flex-col items-start gap-4">
            {which !== "off" && !compact && <FogOrb />}
            <div className="min-w-0 space-y-3">
              <h2
                ref={heading}
                data-testid="onboarding-heading"
                {...(refused ? { tabIndex: -1 } : {})}
                className={`${GREETING} outline-none`}
              >
                {name ? say(`Hola, ${name}`, `Hello, ${name}`) : say("Hola", "Hello")}
              </h2>
              {compact ? null : which === "create" ? (
                <div className="max-w-prose space-y-2 text-base leading-relaxed">
                  <p className="text-foreground">
                    {say(
                      "Tu Alter aprende qué herramientas usas, cómo trabajas y cómo escribes, y empieza a quitarte trabajo desde hoy.",
                      "Your Alter learns the tools you use, how you work and how you write, and starts taking work off your plate today.",
                    )}
                  </p>
                  <p className="text-muted-foreground">
                    {say(
                      "Son unos 10 minutos. Puedes saltarte cualquier pregunta, y nada se guarda ni se envía sin que lo veas.",
                      "It takes about 10 minutes. Skip any question; nothing is saved or sent without you seeing it.",
                    )}
                  </p>
                </div>
              ) : (
                <p
                  {...(refused ? { role: "alert" } : {})}
                  className="max-w-prose text-base leading-relaxed text-muted-foreground"
                >
                  {blockedSentence(say, which)}
                </p>
              )}
            </div>
          </div>
          {compact && !hasRequest && compactAction}
          {full && (
            <div className="flex flex-col gap-3">
              <div
                data-testid="onboarding-actions"
                aria-busy={creating || undefined}
                className={`flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3 ${ENTER_LATE}`}
              >
                <Button
                  size="lg"
                  disabled={creating}
                  focusableWhenDisabled
                  onClick={start}
                  // IN-07: a stable name; "Setting up your Alter…" is announced once, by the status line below.
                  aria-label={say("Preparar mi Alter", "Set up my Alter")}
                  data-testid="onboarding-start"
                  className="glass-primary h-12 w-full whitespace-nowrap text-primary-foreground hover:bg-primary active:scale-[0.98] motion-reduce:active:scale-100 sm:h-11 sm:w-auto"
                >
                  {creating ? (
                    <>
                      <Spinner />
                      {say("Preparando tu Alter…", "Setting up your Alter…")}
                    </>
                  ) : (
                    <>
                      {say("Preparar mi Alter", "Set up my Alter")}
                      <ArrowRight aria-hidden="true" className="size-4" />
                    </>
                  )}
                </Button>
                <Button
                  variant="ghost"
                  onClick={onLater}
                  data-testid="onboarding-later"
                  className="w-full text-muted-foreground max-lg:h-11 sm:w-auto lg:h-9"
                >
                  {say("Ahora no", "Not now")}
                </Button>
              </div>
              <StatusLine say={say} status={noAgent.status} />
            </div>
          )}
          {children}
          {compact && hasRequest && compactAction}
        </div>
      </div>
    </section>
  );
}

/** How long "Ahora no" keeps the hero compact before the full hero returns once (UI-SPEC § 1.3). */
export const HERO_LATER_DAYS = 7;

const DAY_MS = 86_400_000;

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

/** The browser key, per organization × person: `scope` is Today's `${organizationId}/${userId}`. */
export const heroLaterKey = (scope: string) => `ocw.onboardingHero.later/${scope}`;

/**
 * Whether "Ahora no" was pressed within the last 7 days (inclusive). A missing, malformed or future-dated value, or a
 * store that throws, reads as false: the full hero shows, and nothing else depends on this value (T-33-04-02).
 */
export function readHeroLater(store: KeyValueStore | undefined, scope: string, now: Date): boolean {
  try {
    const value = store?.getItem(heroLaterKey(scope));
    if (!value) return false;
    const at = Date.parse(value);
    // Only the exact ISO form `writeHeroLater` stores counts; anything else is someone else's or a broken value.
    if (!Number.isFinite(at) || new Date(at).toISOString() !== value) return false;
    const elapsed = now.getTime() - at;
    return elapsed >= 0 && elapsed <= HERO_LATER_DAYS * DAY_MS;
  } catch {
    return false;
  }
}

/** Remembers "Ahora no" at `now`; a blocked or full storage (or an invalid time) is ignored. */
export function writeHeroLater(store: KeyValueStore | undefined, scope: string, now: Date): void {
  try {
    store?.setItem(heroLaterKey(scope), now.toISOString());
  } catch {
    // Private mode, a full quota or an invalid time: the full hero simply shows again next time.
  }
}
