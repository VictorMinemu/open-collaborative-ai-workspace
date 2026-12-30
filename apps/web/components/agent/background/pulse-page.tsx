"use client";
import {
  AutomationTimeZone,
  type MyPulse,
  type MyPulseView,
  PRODUCT_NAME,
  PULSE_LIMITS,
  type PulseMissing,
  type PulsePlan,
  pulsePlanWhen,
} from "@ocw/contracts";
import { Activity, Check, MessageCircle, X } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useClock, wallTimeText } from "@/lib/clock";
import {
  myPulseProblem,
  type PulsePress,
  pulseDay,
  useChangeMyPulse,
  useMyPulse,
} from "@/lib/my-pulse-queries";
import { cn } from "@/lib/utils";
import { AgentPagePane } from "../agent-page-pane";
import { agentChatPath, pulsePath, welcomePath } from "../model";
import { localCheck } from "./follow-up-review";
import { days as DAY_NAMES } from "./pulse-facts";
import { actions, field, stack, touch } from "./review-sheet";

type Agent = { id: string; name: string };
/** False: it was not saved, and the page says why. */
type Press = (change: PulsePress) => Promise<boolean>;

/** The person's own page of Pulse (ADR-0198): on, off, when, what is on its mind and what it wrote. */
export function PulsePage({ agent, backHref }: { agent: Agent; backHref: string | null }) {
  useClock();
  const read = useMyPulse(agent.id);
  const change = useChangeMyPulse(agent.id);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");
  const view = read.data;
  const press: Press = async (what) => {
    if (!view?.pulse || change.isPending) return false;
    setProblem("");
    setStatus("");
    try {
      await change.mutateAsync({ version: view.pulse.version, change: what });
      setStatus("Saved");
      return true;
    } catch (e) {
      setProblem(myPulseProblem(e));
      return false;
    }
  };
  return (
    <AgentPagePane
      page="pulse"
      title="Pulse"
      agentName={agent.name}
      icon={Activity}
      backHref={backHref}
      status={read.isPending ? "Loading…" : status}
    >
      {problem ? (
        <p role="alert" className="pt-4 text-destructive text-sm">
          {problem}
        </p>
      ) : null}
      {view ? (
        <MyPulseDetail agent={agent} view={view} now={new Date()} busy={change.isPending} press={press} />
      ) : read.isPending ? (
        <p className="flex items-center gap-2 py-6 text-muted-foreground text-sm">
          <Spinner />
          Loading…
        </p>
      ) : (
        <div className="grid justify-items-start gap-4 py-6 text-sm">
          <p>{read.isError ? "Couldn’t load Pulse." : "Pulse is unavailable here."}</p>
          {read.isError ? (
            <Button variant="outline" className={touch} onClick={() => void read.refetch()}>
              Retry
            </Button>
          ) : null}
        </div>
      )}
    </AgentPagePane>
  );
}

export function MyPulseDetail({
  agent,
  view,
  now,
  busy,
  press,
}: {
  agent: Agent;
  view: MyPulseView;
  now: Date;
  busy: boolean;
  press: Press;
}) {
  if (!view.pulse) return <Missing agent={agent} missing={view.missing ?? "soon"} />;
  const { pulse } = view;
  return (
    <div className="grid min-w-0 gap-8 py-4 text-sm">
      <Status agent={agent} pulse={pulse} now={now} busy={busy} press={press} />
      {pulse.state === "off" ? null : (
        <>
          <Matters pulse={pulse} busy={busy} press={press} />
          <Messages pulse={pulse} />
          {/* A saved change starts the form again from what is true now. */}
          <Hours key={JSON.stringify(pulse.plan)} plan={pulse.plan} busy={busy} press={press} />
        </>
      )}
      <Part title="What it looks at">
        <p className="text-muted-foreground">
          What you can already see in {PRODUCT_NAME}, and your private chats with{" "}
          {pulse.agent?.name ?? agent.name}. A small model reads only how a new message begins, to know if it
          is urgent. While it thinks by itself it can only read: it does nothing until you answer.
        </p>
      </Part>
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-3">
      <h2 id={id} className="font-semibold text-[15px] tracking-tight">
        {title}
      </h2>
      {children}
    </section>
  );
}

const MISSING: Record<PulseMissing, (name: string) => string> = {
  company_off: () => "Your company hasn’t turned Pulse on. An admin can do it in Settings, under Bot policy.",
  agent: (name) => `${name} isn’t ready yet. Pulse starts by itself when it is.`,
  interview: (name) => `First let ${name} get to know you. Pulse starts by itself after that.`,
  time_zone: (name) =>
    `${name} needs your time zone, so that it only writes in your working hours. It is saved when you open the app, so this usually takes a minute.`,
  soon: (name) => `Pulse is getting ready. ${name} will introduce itself in your working hours.`,
};
function Missing({ agent, missing }: { agent: Agent; missing: PulseMissing }) {
  return (
    <div className="grid justify-items-start gap-4 py-6 text-sm">
      <p className="max-w-prose">{MISSING[missing](agent.name)}</p>
      {missing === "interview" ? (
        <Link href={welcomePath(agent.id)} className={cn(buttonVariants(), touch)}>
          Continue the interview
        </Link>
      ) : null}
    </div>
  );
}

const dayText = (day: string) =>
  new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));

function Status({
  agent,
  pulse,
  now,
  busy,
  press,
}: {
  agent: Agent;
  pulse: MyPulse;
  now: Date;
  busy: boolean;
  press: Press;
}) {
  const off = pulse.state === "off";
  const elsewhere = pulse.agent && pulse.agent.id !== agent.id ? pulse.agent : null;
  const writer = pulse.agent?.name ?? agent.name;
  const zone = pulse.plan.timeZone;
  const heading = off
    ? "Off"
    : pulse.pausedUntil
      ? `Paused until ${dayText(pulse.pausedUntil)}`
      : pulse.state === "waiting"
        ? "Getting ready"
        : "On";
  const live = !off && !pulse.pausedUntil && !!pulse.agent;
  return (
    <section
      aria-label="Pulse now"
      className="grid min-w-0 gap-4 rounded-2xl border bg-card p-4 shadow-xs sm:p-5"
    >
      <div className="grid gap-1">
        <p className="flex items-center gap-2 font-semibold text-lg tracking-tight">
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", live ? "bg-success" : "bg-muted-foreground/40")}
          />
          {heading}
        </p>
        <p className="max-w-prose text-muted-foreground">
          {!pulse.agent
            ? "The agent that wrote is gone. Choose who writes from now on."
            : off
              ? `${writer} won’t write first. You can turn it on whenever you want.`
              : `${writer} writes to you when something about your work is worth telling you, and says nothing when it isn’t.`}
        </p>
      </div>
      {off ? null : (
        <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          {live && pulse.next ? (
            <div>
              <dt className="text-muted-foreground text-xs">Next look</dt>
              <dd className="font-medium">
                <time dateTime={pulse.next}>{localCheck(pulse.next, zone)}</time>
              </dd>
              <dd className="text-muted-foreground text-xs">It writes only if something is worth it</dd>
            </div>
          ) : null}
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs">Writes</dt>
            <dd className="font-medium [overflow-wrap:anywhere]">
              {pulsePlanWhen(pulse.plan, wallTimeText)}
            </dd>
          </div>
        </dl>
      )}
      <div className={actions}>
        {pulse.conversationId && pulse.agent ? (
          <Link
            href={agentChatPath(pulse.agent.id, pulse.conversationId)}
            className={cn(buttonVariants({ variant: off ? "outline" : "default" }), touch)}
          >
            <MessageCircle aria-hidden className="size-4" />
            Open chat
          </Link>
        ) : null}
        {off ? (
          <Button className={touch} disabled={busy} onClick={() => void press({ kind: "on" })}>
            Turn on
          </Button>
        ) : elsewhere || !pulse.agent ? (
          <Button
            variant="outline"
            className={touch}
            disabled={busy}
            onClick={() => void press({ kind: "on" })}
          >
            Use {agent.name} instead
          </Button>
        ) : null}
        {off ? null : (
          <>
            {pulse.pausedUntil ? (
              <Button
                variant="outline"
                className={touch}
                disabled={busy}
                onClick={() => void press({ kind: "pause", until: null })}
              >
                Resume now
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  className={touch}
                  disabled={busy}
                  onClick={() => void press({ kind: "pause", until: pulseDay(pulse.plan, now, 1) })}
                >
                  Not today
                </Button>
                <Button
                  variant="outline"
                  className={touch}
                  disabled={busy}
                  onClick={() => void press({ kind: "pause", until: pulseDay(pulse.plan, now, 7) })}
                >
                  Pause a week
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              className={touch}
              disabled={busy}
              onClick={() => void press({ kind: "off" })}
            >
              Turn off
            </Button>
          </>
        )}
      </div>
      {elsewhere ? (
        <p className="text-muted-foreground text-xs">
          Only one of your agents writes first.{" "}
          <Link className="underline underline-offset-2" href={pulsePath(elsewhere.id)}>
            See it in {elsewhere.name}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

function Matters({ pulse, busy, press }: { pulse: MyPulse; busy: boolean; press: Press }) {
  return (
    <Part title="On its mind">
      {pulse.matters.length ? (
        <ul className="grid min-w-0 divide-y rounded-2xl border bg-card shadow-xs">
          {pulse.matters.map((m) => (
            <li
              key={m.id}
              className="flex min-w-0 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
            >
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <p className="font-medium">{m.what}</p>
                {m.why ? <p className="text-muted-foreground">{m.why}</p> : null}
                {m.lookAgainAt ? (
                  <p className="text-muted-foreground text-xs">
                    Looks again · {localCheck(m.lookAgainAt, pulse.plan.timeZone)}
                  </p>
                ) : null}
              </div>
              <div className="-ml-2 flex shrink-0 gap-1 sm:ml-0">
                <Button
                  variant="ghost"
                  size="sm"
                  className={touch}
                  disabled={busy}
                  aria-label={`Done: ${m.what}`}
                  onClick={() => void press({ kind: "close", matterId: m.id, as: "done" })}
                >
                  <Check aria-hidden className="size-4" />
                  Done
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className={touch}
                  disabled={busy}
                  aria-label={`Not this: ${m.what}`}
                  onClick={() => void press({ kind: "close", matterId: m.id, as: "dropped" })}
                >
                  <X aria-hidden className="size-4" />
                  Not this
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">
          Nothing on its mind right now. What it wants to look at again later shows here.
        </p>
      )}
    </Part>
  );
}

const FATES = { unseen: "Not seen yet", read: "Seen", answered: "You answered" } as const;
function Messages({ pulse }: { pulse: MyPulse }) {
  return (
    <Part title="Last messages">
      {pulse.messages.length ? (
        <ol className="grid min-w-0 divide-y rounded-2xl border bg-card shadow-xs">
          {pulse.messages.map((m) => (
            <li key={m.at} className="grid min-w-0 gap-1 px-4 py-3">
              <p className="line-clamp-3 whitespace-pre-line [overflow-wrap:anywhere]">{m.text}</p>
              <p className="text-muted-foreground text-xs">
                <time dateTime={m.at}>{localCheck(m.at, pulse.plan.timeZone)}</time> · {FATES[m.fate]}
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-muted-foreground">It hasn’t written yet.</p>
      )}
    </Part>
  );
}

function Hours({ plan, busy, press }: { plan: PulsePlan; busy: boolean; press: Press }) {
  const [selected, setSelected] = useState<readonly number[]>(plan.days);
  const [start, setStart] = useState(plan.start);
  const [end, setEnd] = useState(plan.end);
  const [zone, setZone] = useState(plan.timeZone);
  const [messages, setMessages] = useState(String(plan.messagesPerDay));
  const [shown, setShown] = useState(false);
  const alert = useRef<HTMLParagraphElement>(null);
  const { min, max } = PULSE_LIMITS.messagesPerDay;
  const perDay = Number(messages);
  const issue = !selected.length
    ? "Choose at least one day."
    : !start || !end || start === end
      ? "Choose different start and end times."
      : !AutomationTimeZone.safeParse(zone.trim()).success
        ? "Write a time zone like Europe/Madrid."
        : !Number.isInteger(perDay) || perDay < min || perDay > max
          ? `Choose from ${min} to ${max} messages a day.`
          : null;
  const next = {
    days: [...selected].sort((a, b) => a - b),
    start,
    end,
    timeZone: zone.trim(),
    messagesPerDay: perDay,
  };
  const same =
    JSON.stringify(next) ===
    JSON.stringify({
      days: [...plan.days].sort((a, b) => a - b),
      start: plan.start,
      end: plan.end,
      timeZone: plan.timeZone,
      messagesPerDay: plan.messagesPerDay,
    });
  useEffect(() => {
    if (shown && issue) alert.current?.focus();
  }, [shown, issue]);
  return (
    <Part title="When it may write">
      <form
        className="grid min-w-0 gap-4 rounded-2xl border bg-card p-4 shadow-xs sm:p-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (issue) setShown(true);
          else void press({ kind: "hours", ...next });
        }}
      >
        <fieldset disabled={busy} className="grid min-w-0 gap-4">
          <fieldset>
            <legend className="mb-2">Days</legend>
            <div className="flex flex-wrap gap-2">
              {[1, 2, 3, 4, 5, 6, 0].map((i) => (
                <Button
                  key={DAY_NAMES[i]}
                  type="button"
                  className="min-h-11 min-w-11 px-3 lg:min-h-9"
                  aria-pressed={selected.includes(i)}
                  variant={selected.includes(i) ? "default" : "outline"}
                  onClick={() =>
                    setSelected((old) => (old.includes(i) ? old.filter((n) => n !== i) : [...old, i]))
                  }
                >
                  {DAY_NAMES[i]}
                </Button>
              ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label className={stack}>
              From
              <input
                className={field}
                type="time"
                required
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label className={stack}>
              To
              <input
                className={field}
                type="time"
                required
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
            <label className={cn(stack, "max-sm:col-span-2")}>
              Time zone
              <input
                className={field}
                required
                autoComplete="off"
                spellCheck={false}
                value={zone}
                onChange={(e) => setZone(e.target.value)}
              />
            </label>
            <label className={cn(stack, "max-sm:col-span-2")}>
              Messages a day, at most
              <input
                className={field}
                type="number"
                inputMode="numeric"
                required
                min={min}
                max={max}
                step={1}
                value={messages}
                onChange={(e) => setMessages(e.target.value)}
              />
            </label>
          </div>
          {end && end < start ? <p className="text-muted-foreground">Ends the following day.</p> : null}
          {shown && issue ? (
            <p ref={alert} role="alert" tabIndex={-1} className="text-destructive outline-none">
              {issue}
            </p>
          ) : null}
          <div className={actions}>
            <Button type="submit" className={touch} disabled={same || busy}>
              Save
            </Button>
          </div>
        </fieldset>
      </form>
    </Part>
  );
}
