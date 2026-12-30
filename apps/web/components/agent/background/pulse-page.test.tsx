import { randomUUID } from "node:crypto";
import type { MyPulse, MyPulseView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { setClock } from "@/lib/clock";
import { hasMyPulse, pulseDay } from "@/lib/my-pulse-queries";
import { MyPulseDetail } from "./pulse-page";

const agent = { id: randomUUID(), name: "Nova" };
const NOW = new Date("2027-01-12T10:00:00Z");
const base = (over: Partial<MyPulse> = {}): MyPulse => ({
  version: 3,
  state: "on",
  agent,
  plan: {
    days: [1, 2, 3, 4, 5],
    start: "09:00",
    end: "17:00",
    timeZone: "Europe/Madrid",
    messagesPerDay: 5,
    wakesPerDay: 12,
  },
  pausedUntil: null,
  conversationId: randomUUID(),
  next: "2027-01-12T12:00:00.000Z",
  matters: [],
  messages: [],
  ...over,
});
const render = (view: MyPulseView, busy = false) =>
  renderToStaticMarkup(
    <MyPulseDetail agent={agent} view={view} now={NOW} busy={busy} press={async () => true} />,
  );
const show = (over: Partial<MyPulse> = {}) => render({ missing: null, pulse: base(over) });
/** The names of its buttons and links, in order. */
const names = (html: string) =>
  [...html.matchAll(/<(?:button|a)\b[^>]*>(.*?)<\/(?:button|a)>/gs)].map((m) =>
    m[1]?.replace(/<[^>]+>/g, "").trim(),
  );

it("says when it thinks next without promising a message, and offers less at once", () => {
  const html = show();
  expect(html).toContain("On");
  expect(html).toContain("Next look");
  expect(html).toContain("It writes only if something is worth it");
  expect(names(html)).toEqual(expect.arrayContaining(["Open chat", "Not today", "Pause a week", "Turn off"]));
  expect(names(html)).not.toContain("Turn on");
});

it("says its hours in the person's own clock, also when they end the next day", () => {
  setClock("h12");
  try {
    expect(show()).toContain("9:00 AM–5:00 PM (Europe/Madrid)");
    const night = { ...base().plan, start: "22:00", end: "06:00" };
    expect(show({ plan: night })).toContain("10:00 PM–6:00 AM the next day");
  } finally {
    setClock("auto");
  }
});

it("shows a pause with its day and how to end it, and an Off that only the person ends", () => {
  const paused = show({ pausedUntil: "2027-01-18", next: null });
  expect(paused).toContain("Paused until Monday 18 January");
  expect(names(paused)).toContain("Resume now");
  expect(names(paused)).not.toContain("Not today");
  const off = show({ state: "off", next: null });
  expect(names(off)).toContain("Turn on");
  expect(off).toContain("Nova won’t write first");
  // What is off has nothing to schedule.
  expect(names(off)).not.toEqual(expect.arrayContaining(["Save"]));
});

it("lists what it has on its mind and what it wrote, with what came of it", () => {
  const html = show({
    matters: [
      {
        id: randomUUID(),
        what: "Ana’s budget",
        why: "She waits for it",
        lookAgainAt: "2027-01-13T09:00:00.000Z",
      },
    ],
    messages: [
      { at: "2027-01-12T08:05:00.000Z", text: "Carla needs an answer today.", fate: "answered" },
      { at: "2027-01-11T08:05:00.000Z", text: "Invoices stopped.", fate: "unseen" },
    ],
  });
  for (const text of [
    "Ana’s budget",
    "She waits for it",
    "Looks again",
    "Carla needs an answer today.",
    "You answered",
    "Not seen yet",
  ])
    expect(html).toContain(text);
  expect(html).toContain('aria-label="Done: Ana’s budget"');
  expect(html).toContain('aria-label="Not this: Ana’s budget"');
  expect(show()).toContain("Nothing on its mind right now");
});

it("says what it looks at, and names no account it cannot read", () => {
  const html = show();
  expect(html).toContain("your private chats with Nova");
  expect(html).not.toMatch(/mail|calendar/iu);
});

it("says who writes when it is another of their agents, and lets them move it here", () => {
  const html = show({ agent: { id: randomUUID(), name: "Orion" } });
  expect(html).toContain("Orion writes to you");
  expect(names(html)).toContain("Use Nova instead");
  expect(show({ agent: null })).toContain("The agent that wrote is gone");
});

it("tells what is missing in the order they would solve it", () => {
  const missing = (m: MyPulseView["missing"]) => render({ missing: m, pulse: null });
  expect(missing("company_off")).toContain("Your company hasn’t turned Pulse on");
  expect(missing("agent")).toContain("Nova isn’t ready yet");
  expect(missing("interview")).toContain(`/agent/${agent.id}/welcome`);
  expect(missing("time_zone")).toContain("time zone");
  expect(missing("soon")).toContain("Nova will introduce itself");
});

it("counts days in the person's zone, and shows nothing until the company is known to have it", () => {
  const plan = { ...base().plan, timeZone: "Pacific/Auckland" };
  expect(pulseDay(plan, new Date("2027-01-12T12:00:00Z"), 1)).toBe("2027-01-14");
  expect(hasMyPulse(undefined)).toBe(false);
  expect(hasMyPulse({ missing: "company_off", pulse: null })).toBe(false);
  expect(hasMyPulse({ missing: "soon", pulse: null })).toBe(true);
});
