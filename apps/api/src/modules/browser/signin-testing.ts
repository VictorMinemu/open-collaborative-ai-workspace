import { expect } from "vitest";
import { codeOf, type Json, ok, type Res } from "../../testing-sandbox";
import type { LiveStack } from "./live-testing";

/**
 * A sign-in as it runs (ADR-0188), for the integration tests: a scripted bot that looks at the page and describes what it
 * sees with the refs of that look, as the model does, and a person who answers the card. The in-memory sandboxd plays the
 * site from a script (`/__control/browser/flow`).
 */
export interface Bot {
  id: string;
  dm: string;
}

/** What the bot says besides what it reads: the kind of wait, the words, a claim that is wrong on purpose. */
type Says = Json | undefined;

/** `heard`: every answer the bot or the person gets, for a test that sweeps them. */
export function signInTesting(l: LiveStack, heard: (r: Res) => void = () => {}) {
  const { s } = l;
  const scout = (): Bot => ({ id: s.scoutId, dm: s.samDm });
  async function control(path: string, body: Json = {}): Promise<void> {
    const res = await fetch(`${s.sandboxd.url}/__control${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
  }
  const kept = async (asked: Promise<Res>): Promise<Res> => {
    const r = await asked;
    heard(r);
    return r;
  };
  const rows = async (sql: string, params: unknown[] = []) => (await s.su.query(sql, params)).rows as Json[];
  const requestOf = async (contextId: string) =>
    (
      await rows("select * from app.browser_signin_requests where context_id = $1 order by created_at desc", [
        contextId,
      ])
    )[0] as Json;
  /** A bot's own route in `who`'s private chat with it. */
  const bot = (name: string, ev: Json, agentId: string, body: Json = {}) =>
    kept(s.cell(`/browser/${name}`, { eventId: ev.eventId, agentId, ...body }));

  /** One look at the page and what the bot says of it. */
  async function say(ev: Json, b: Bot = scout(), over: Says = undefined): Promise<Json> {
    const { text } = await ok(bot("snapshot", ev, b.id));
    const page = String(text);
    const fields = [...page.matchAll(/\[(f-(\w+))\] textbox/g)].map((m) => ({
      ref: m[1],
      kind: m[2],
      label: `Your ${m[2]}`,
    }));
    const options = [...page.matchAll(/\[(way-\d+)\] button "([^"]*)"/g)].map((m) => ({
      ref: m[1],
      label: m[2],
    }));
    const asks = fields.length + options.length > 0;
    const r = await bot("signin", ev, b.id, {
      reason: "Read the open invoices",
      next: asks ? "ask" : "in",
      ...(fields.length > 0 ? { fields, submit: "go" } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(/incorrect/i.test(page) ? { refused: true } : {}),
      ...over,
    });
    return r.status === 200 ? (r.body as Json) : { refused: codeOf(r) };
  }
  /** The bot goes on in its turn until somebody else has to do something. */
  async function goOn(ev: Json, b: Bot = scout(), over: Says = undefined): Promise<Json> {
    for (let i = 0; ; i += 1) {
      const said = await say(ev, b, over);
      if (i > 6 || !["filled", "look"].includes(said.status as string)) return said;
    }
  }
  /** The bot opens the site's sign-in page, looks and asks. */
  async function ask(host: string, b: Bot = scout(), who = s.sam, over: Says = undefined) {
    const closing = await s.turnOf(who, b.dm, b.id);
    await bot("close", closing, b.id);
    // Each case starts as if the bot's history here had been reset (sticky member data, #292).
    await s.su.query("delete from app.agent_member_data where agent_id = $1", [b.id]);
    const ev = await s.turnOf(who, b.dm, b.id);
    const opened = await ok(bot("open", ev, b.id, { url: `https://${host}/login` }));
    const contextId = opened.contextId as string;
    const answer = await goOn(ev, b, over);
    const r = await requestOf(contextId);
    return { ev, opened, contextId, answer, messageId: (r?.card_message_id ?? null) as string };
  }

  const path = (messageId: string) => `/api/v1/browser/sign-in-requests/${messageId}`;
  const view = (messageId: string, who = s.sam) => kept(who.request("GET", path(messageId)) as Promise<Res>);
  const answer = (messageId: string, body: Json, who = s.sam) =>
    kept(who.request("POST", path(messageId), body) as Promise<Res>);
  /** Every turn the card gave the bot, oldest first. */
  const wakes = async (messageId: string) =>
    (
      await rows(
        "select payload from app.stream_events where type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $1 order by seq",
        [messageId],
      )
    ).map((r) => r.payload as Json);
  /** The bot's turn after an answer: it looks and says what comes next. Returns the card as it is then. */
  async function follow(messageId: string, b: Bot = scout(), over: Says = undefined, who = s.sam) {
    const wake = (await wakes(messageId)).at(-1);
    if (!wake) throw new Error("the card gave the bot no turn");
    const said = await goOn(wake, b, over);
    return { said, view: await ok(view(messageId, who)) };
  }
  /** The person answers and the bot goes on; the card as it is then. */
  async function answered(messageId: string, body: Json, over: Says = undefined, b: Bot = scout()) {
    expect(await ok(answer(messageId, body))).toMatchObject({ step: { kind: "none" }, busy: false });
    return (await follow(messageId, b, over)).view;
  }
  const submit = (
    messageId: string,
    stepNo: number,
    values: Json,
    save = true,
    over: Says = undefined,
    b: Bot = scout(),
  ) => answered(messageId, { action: "submit", stepNo, values, save }, over, b);

  return {
    control,
    flow: (host: string, steps: Json[], more: Json = {}) =>
      control("/browser/flow", { host, steps, ...more }),
    fake: (contextId: string) => s.sandboxd.stats().browser.contexts.find((c) => c.contextId === contextId),
    rows,
    requestOf,
    bot,
    say,
    goOn,
    ask,
    view,
    answer,
    wakes,
    follow,
    answered,
    submit,
  };
}
