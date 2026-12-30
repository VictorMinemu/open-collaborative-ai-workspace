import type { Looking } from "./cases-look.ts";
import type { Day } from "./days.ts";
import type { Earlier, Item, Matter, Moment } from "./moment.ts";

/**
 * One wake after another as the API plays them: first read, report, checks of the server, second look. The models are
 * handed in, so the same code runs in the evaluation and, with invented answers, in its test.
 */

export interface Report {
  message: string | null;
  draft: string | null;
  gaps?: string[] | undefined;
  about: { key: string; state?: string | undefined }[];
  matters: {
    id?: string | undefined;
    what?: string | undefined;
    why?: string | undefined;
    lookAgainAt?: string | null | undefined;
    done?: boolean | undefined;
  }[];
  unwanted?: boolean | undefined;
}
export interface Models {
  firstRead(m: Moment): Promise<"now" | "later">;
  report(m: Moment): Promise<Report>;
  secondLook(m: Moment, sent: Report, about: Item[]): Promise<"send" | "wait">;
}
/** One step of a wake that has tools: ask one of them, or report. */
export type Step = { use: { tool: string; query: string } | null; report: Report | null };
/** `later`: the first read left it for the next wake. The rest are the reasons of `checkPending`, and `held`. */
export type Outcome = "sent" | "silent" | "later" | "limit" | "closed" | "told_before" | "held";
export interface Played {
  moment: Moment;
  outcome: Outcome;
  report: Report | null;
}

const SOURCES = /^(?:approvals|messages|work_zone|follow_ups|requests|automations):/u;
const stateOf = (m: Moment, a: { key: string; state?: string | undefined }) =>
  (m.items ?? []).find((i) => i.key === a.key)?.state ?? a.state ?? null;

/** What the server proves before a message leaves, in its order (`checkPending`). Null: it may leave. */
export function refused(m: Moment, r: Report, told: ReadonlyMap<string, string | null>): Outcome | null {
  if ((m.left ?? 5) <= 0) return "limit";
  if (m.cause === "introduction") return null;
  const items = new Set((m.items ?? []).map((i) => i.key));
  if (r.about.some((a) => SOURCES.test(a.key) && !items.has(a.key))) return "closed";
  const known = r.about.every((a) => {
    const state = stateOf(m, a);
    return told.has(a.key) && (state === null || told.get(a.key) === state);
  });
  return known && !promisedAgain(m) ? "told_before" : null;
}
/** They answered the last message, and what the agent set itself to look at again has come since. */
function promisedAgain(m: Moment): boolean {
  const last = (m.earlier ?? []).filter(
    (e) => e.fate === "answered" || e.fate === "read" || e.fate === "unseen",
  )[0];
  return (
    last?.fate === "answered" &&
    (m.matters ?? []).some((x) => x.lookAgainAt && x.lookAgainAt > last.at && x.lookAgainAt <= m.now)
  );
}

/** Nothing is told yet but what the moment itself says was. */
const toldIn = (m: Moment) =>
  new Map((m.items ?? []).filter((i) => !i.new).map((i) => [i.key, i.state] as [string, string | null]));

export async function playMoment(
  m: Moment,
  models: Models,
  told: ReadonlyMap<string, string | null> = toldIn(m),
): Promise<Played> {
  if (m.cause === "news" && (await models.firstRead(m)) === "later")
    return { moment: m, outcome: "later", report: null };
  const report = await models.report(m);
  if (!report.message) return { moment: m, outcome: "silent", report };
  const no = refused(m, report, told);
  if (no) return { moment: m, outcome: no, report };
  if (m.cause === "introduction") return { moment: m, outcome: "sent", report };
  const keys = new Set(report.about.map((a) => a.key));
  const about = (m.items ?? []).filter((i) => keys.has(i.key)).map((i) => ({ ...i, new: true }));
  return {
    moment: m,
    outcome: (await models.secondLook(m, report, about)) === "send" ? "sent" : "held",
    report,
  };
}

/** One search: with its words, so that "I found no…" can be checked against what it looked for. */
export type Asked = NonNullable<Step["use"]>;

/** More than any of these cases needs. The agent is told how many are left. */
export const LOOKS = 5;

/** A wake that asks its reading tools by itself. What they returned becomes what it read, and the rest is any moment. */
export async function playLook(
  c: Looking,
  models: Models,
  step: (m: Moment, left: number) => Promise<Step>,
): Promise<{ played: Played; asked: Asked[] }> {
  const read: { tool: string; text: string }[] = [];
  const asked: Asked[] = [];
  for (;;) {
    const m: Moment = { ...c, read };
    const { use, report } = await step(m, LOOKS - asked.length);
    if (report || !use || asked.length >= LOOKS) {
      if (!report) throw new Error("neither a tool nor a report");
      return { played: await playMoment(m, { ...models, report: async () => report }), asked };
    }
    asked.push(use);
    read.push({ tool: `${use.tool}: ${use.query}`, text: c.offers[use.tool] ?? "Nothing was found." });
  }
}

/** The day, each wake with what the ones before left. */
export async function playDay(day: Day, models: Models): Promise<Played[]> {
  const played: Played[] = [];
  const told = new Map<string, string | null>();
  const settled = new Set<string>();
  const replied = new Set<string>();
  const earlier: Earlier[] = [];
  const heard = [...(day.said ?? [])];
  let matters: Matter[] = [...(day.matters ?? [])];
  let made = 0;
  let sent = 0;
  for (const { now, cause } of day.wakes) {
    const there = (x: { from: string; until?: string }) => x.from <= now && (!x.until || now < x.until);
    const moment: Moment = {
      id: `${day.id} ${now.slice(11, 16)}`,
      lang: day.lang,
      now,
      cause,
      expect: "either",
      because: day.because,
      left: 5 - sent,
      items: (day.items ?? [])
        .filter((x) => there(x) && !settled.has(x.item.key))
        .map(({ item }) => ({ ...item, new: told.get(item.key) !== item.state }))
        .sort((a, b) => b.at.localeCompare(a.at)),
      said: heard.filter((s) => s.at <= now).sort((a, b) => b.at.localeCompare(a.at)),
      matters: [...matters],
      earlier: [...earlier],
      read: (day.read ?? []).filter(there).map(({ tool, text }) => ({ tool, text })),
    };
    const p = await playMoment(moment, models, told);
    played.push(p);
    for (const c of p.report?.matters ?? []) {
      if (c.id) {
        matters = c.done
          ? matters.filter((m) => m.id !== c.id)
          : matters.map((m) =>
              m.id === c.id
                ? {
                    ...m,
                    what: c.what || m.what,
                    why: c.why || m.why,
                    lookAgainAt: c.lookAgainAt === undefined ? m.lookAgainAt : c.lookAgainAt,
                  }
                : m,
            );
      } else if (c.what && !c.done)
        matters.push({
          id: `0199a6f0-0000-7000-9000-${String(++made).padStart(12, "0")}`,
          what: c.what,
          why: c.why || null,
          lookAgainAt: c.lookAgainAt ?? null,
        });
    }
    if (!p.report?.message || p.outcome === "later") continue;
    const text = [p.report.message, p.report.draft].filter(Boolean).join("\n\n");
    if (p.outcome !== "sent") {
      earlier.unshift({ at: now, text, fate: p.outcome as Earlier["fate"], answer: null });
      continue;
    }
    sent += 1;
    for (const a of p.report.about) told.set(a.key, stateOf(moment, a));
    const keys = p.report.about.map((a) => a.key);
    const reply = (day.replies ?? []).find(
      (r) => !replied.has(r.to) && (r.to === "" ? !keys.some((k) => SOURCES.test(k)) : keys.includes(r.to)),
    );
    if (reply) {
      replied.add(reply.to);
      for (const key of reply.settles ?? []) settled.add(key);
      heard.push({ at: new Date(Date.parse(now) + 600_000).toISOString(), text: reply.text });
    }
    earlier.unshift({ at: now, text, fate: reply ? "answered" : "read", answer: reply?.text ?? null });
  }
  return played;
}
