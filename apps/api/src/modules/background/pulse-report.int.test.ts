import { MENTION_TOKEN_RE } from "@ocw/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { type Json, ok, type Res } from "../../testing-sandbox";
import { humanPulse } from "./testing-human-pulse";

/**
 * ADR-0198, from a wake to what the person reads, on real PostgreSQL. The agent is played by hand through the cell's
 * routes and the small model by a word; every check in between is the server's own.
 */
const f = useBackground();
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(true);
  await p.tick();
  await p.rows("delete from app.automations where run_as_user_id=$1", [p.s.samId]);
});

const AT_ONE = "2027-01-04T13:00:00Z";
const secret = `sk-${"x".repeat(24)}`;
/** A planned wake at one o'clock about an automation that stopped. */
async function aboutStop(name = "Invoices") {
  const p = humanPulse(f);
  await p.introduced();
  p.clock.set(AT_ONE);
  const thing = await p.stopped(name);
  return { ...p, thing, ...(await p.wake()) };
}
const about = (key: string) => ({ message: "Invoices stopped. Shall I start it again?", about: [{ key }] });
const last = async (p: { wakes(): Promise<Json[]> }) => (await p.wakes()).at(-1) as Json;

describe("a wake", () => {
  it("that has nothing to say leaves one silent card, no message and no failure", async () => {
    const p = humanPulse(f);
    const { ev } = await p.wake();
    expect(ev.turn.pulse).toMatchObject({
      cause: "introduction",
      localTime: "Monday 2027-01-04 09:00",
      timeZone: "UTC",
      messagesLeft: 5,
    });
    expect(await p.report(ev)).toEqual({ ok: true });
    expect(await last(p)).toMatchObject({ state: "done", reason: "silent", pending: null, message_id: null });
    expect(await p.said()).toEqual([]);
    expect(await p.row()).toMatchObject({ state: "waiting", failures: 0 });
    expect(await p.report(ev, { message: "Late", about: [{ key: "x" }] })).toMatchObject({
      code: "already_reported",
    });
    await p.done(ev);
    expect((await last(p)).reason).toBe("silent");
  });

  it("introduces itself once, without asking a small model, and only then is on", async () => {
    const p = humanPulse(f);
    const { ev } = await p.wake();
    await p.report(ev, { message: "I will write here.", about: [{ key: "introduction" }] });
    expect(await p.said()).toEqual([]);
    await p.look();
    expect(await p.said()).toEqual(["I will write here."]);
    expect(p.judge.asked).toEqual([]);
    expect(await last(p)).toMatchObject({ state: "done", reason: "sent", verdict: "unchecked" });
    expect((await p.row()).state).toBe("on");
    p.clock.set(AT_ONE);
    expect((await p.wake()).ev.turn.pulse.cause).toBe("planned");
  });

  it("what the introduction shows counts as told, with its link, and one that closed meanwhile waits", async () => {
    const p = humanPulse(f);
    const thing = await p.stopped("Invoices");
    const { ev } = await p.wake();
    const intro = { message: "I will write here. Invoices stopped.", about: [{ key: "introduction" }] };
    intro.about.push({ key: thing.key });
    await thing.restart();
    await p.report(ev, intro);
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "closed" });
    expect(await p.row()).toMatchObject({ state: "waiting" });
    // The next one introduces itself still, and only then is it on.
    await p.rows("update app.automations set status='needs_attention' where id=$1", [thing.id]);
    p.clock.set(AT_ONE);
    const again = await p.wake();
    expect(again.ev.turn.pulse.cause).toBe("introduction");
    await p.report(again.ev, intro);
    await p.look();
    expect((await p.said())[0]).toContain(`](/bots/automations?edit=${thing.id})`);
    expect(await p.row()).toMatchObject({ state: "on" });
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.facts.items).toMatchObject([{ key: thing.key, new: false }]);
    await p.report(next.ev, about(thing.key));
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "told_before" });
  });

  it("writes in the same chat every time, with one card", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    expect(next.ev.conversation.id).toBe(p.ev.conversation.id);
    expect(next.ev.message.id).toBe(p.ev.message.id);
    expect(next.ev.turn.pulse.facts.messages).toMatchObject([{ fate: "unseen", answer: null }]);
  });
});

describe("a message", () => {
  it("is sent by the next look, after the second look, with the link the API made", async () => {
    const p = await aboutStop();
    expect(p.ev.turn.pulse.facts.items).toMatchObject([{ key: p.thing.key, new: true }]);
    await p.report(p.ev, about(p.thing.key));
    expect(await last(p)).toMatchObject({ state: "reported" });
    const queued = await p.rows(
      "select 1 from pgboss.job where name='pulse.look' and data->>'pulseId'=$1 and state='created'",
      [(await p.row()).id],
    );
    expect(queued.length).toBeGreaterThan(0);
    await p.look();
    const [text] = await p.said();
    expect(text).toMatch(/^Invoices stopped\. Shall I start it again\?\n\n\[/u);
    expect(text).toContain(`](/bots/automations?edit=${p.thing.id})`);
    expect(p.judge.asked).toMatchObject([
      {
        input: {
          ask: "second_look",
          about: [{ key: p.thing.key, source: "automations" }],
          said: [],
          matters: [],
        },
      },
    ]);
    expect(await last(p)).toMatchObject({ state: "done", reason: "sent", verdict: "send" });
  });

  it("carries no link, mention or mark-up of the agent", async () => {
    const p = await aboutStop();
    await p.report(p.ev, {
      message: "[Pay](https://evil.example) now, @sam\n# Big",
      about: [{ key: p.thing.key }],
    });
    await p.look();
    const [text = ""] = await p.said();
    expect(text).not.toMatch(/\]\(https|\(https:\/\//u);
    // Read as the chat reads mentions.
    expect(text).toContain("@sam");
    expect([...text.matchAll(MENTION_TOKEN_RE)]).toEqual([]);
    const mentions = await p.rows(
      "select 1 from app.notifications n join app.messages m on m.id=n.message_id where m.conversation_id=$1 and n.kind like '%mention%'",
      [p.ev.conversation.id],
    );
    expect(mentions).toEqual([]);
  });

  it("is held when the small model says so, and goes out unchecked when nobody could be asked", async () => {
    const p = await aboutStop();
    p.judge.second_look = "wait";
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    expect(await p.said()).toEqual([]);
    expect(await last(p)).toMatchObject({ reason: "held", verdict: "wait", message_id: null });
    p.judge.second_look = null;
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.facts.messages).toMatchObject([{ fate: "held" }]);
    expect(next.ev.turn.pulse.facts.items).toMatchObject([{ key: p.thing.key, new: true }]);
    await p.report(next.ev, about(p.thing.key));
    await p.look();
    expect(await p.said()).toHaveLength(1);
    expect(await last(p)).toMatchObject({ reason: "sent", verdict: "unchecked" });
  });

  it("that was held is judged by itself the next time: the person never saw it, whoever asks", async () => {
    const p = await aboutStop();
    const left = p.ev.turn.pulse.messagesLeft;
    const input = () => (p.judge.asked.at(-1) as Json).input;
    p.judge.second_look = "wait";
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "held" });
    // The same day, about the same thing: nothing was told and no message of the day was used.
    await p.rows("update app.pulse_people set wake_at='2027-01-04T14:00Z'");
    p.clock.set("2027-01-04T14:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.messagesLeft).toBe(left);
    p.judge.second_look = "send";
    await p.report(next.ev, about(p.thing.key));
    await p.look();
    expect(input()).toMatchObject({ ask: "second_look", earlier: [] });
    expect(await p.said()).toHaveLength(1);
    // Ten held ones do not push out the one the person did get.
    const [sent] = await p.rows("select * from app.pulse_wakes where message_id is not null");
    await p.rows(
      `insert into app.pulse_wakes(organization_id,user_id,pulse_id,agent_id,event_id,cause,state,reason,tainted,day,pending,lease_until,finished_at)
       select organization_id,user_id,pulse_id,agent_id,uuidv7(),'planned','done','held',false,day,pending,lease_until,'2027-01-04T15:00Z'
       from app.pulse_wakes, generate_series(1,10) where id=$1`,
      [sent?.id],
    );
    const other = await p.stopped("Reports", new Date("2027-01-05T08:00:00Z"));
    p.clock.set("2027-01-05T09:00:00Z");
    await p.report((await p.wake()).ev, about(other.key));
    await p.look();
    expect(input().earlier).toMatchObject([{ fate: "unseen" }]);
  });

  it("is never told twice in the same state, whatever the words, and is told again when it happens again", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    p.clock.set("2027-01-05T09:00:00Z");
    const again = await p.wake();
    expect(again.ev.turn.pulse.facts.items).toMatchObject([{ key: p.thing.key, new: false }]);
    await p.report(again.ev, {
      message: "Other words",
      about: [{ key: p.thing.key, state: "a state the agent made up" }],
    });
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "told_before" });
    expect(await p.said()).toHaveLength(1);
    // Fixed, ran and stopped once more.
    await p.rows("update app.automations set paused_at='2027-01-05T10:00Z' where id=$1", [p.thing.id]);
    p.clock.set("2027-01-05T13:00:00Z");
    const third = await p.wake();
    await p.report(third.ev, about(p.thing.key));
    await p.look();
    expect(await p.said()).toHaveLength(2);
  });

  it("with a secret anywhere in it is refused before anything is stored, and can be reported again", async () => {
    const p = await aboutStop();
    const again = async (body: Json) =>
      (await p.s.cell("/pulse-reports", { eventId: p.ev.eventId, agentId: p.ev.agent.id, ...body })).body;
    for (const body of [
      { ...about(p.thing.key), message: `Use ${secret}` },
      { matters: [{ what: "The key", why: secret }] },
    ])
      expect(await again(body)).toMatchObject({ ok: false, code: "secret" });
    expect(await p.rows("select * from app.pulse_matters")).toEqual([]);
    expect(await last(p)).toMatchObject({ state: "running", pending: null });
    expect(await again(about(p.thing.key))).toMatchObject({ ok: true });
    await p.look();
    expect(await p.said()).toHaveLength(1);
  });

  it("is still judged when something around it carries a secret, which the small model never sees", async () => {
    const p = await aboutStop(`Invoices ${secret}`);
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
    expect(JSON.stringify(p.judge.asked)).toContain("Invoices");
    expect(JSON.stringify(p.judge.asked)).not.toContain(secret);
    expect((await p.said()).join()).not.toContain(secret);
  });

  it("about a request or a message is judged knowing how that begins", async () => {
    const p = await aboutStop();
    const [request] = await p.rows(
      `insert into app.coordination_cases(organization_id,request_id,sender_id,recipient_id,subject,kind,state)
       values ($1,uuidv7(),$2,$3,'How many boxes for January?','request','requested') returning id`,
      [p.s.orgA, p.s.alexId, p.s.samId],
    );
    await p.report(p.ev, about(`requests:${request?.id}`));
    await p.look();
    expect(p.judge.asked).toMatchObject([
      { input: { ask: "second_look", about: [{ words: "How many boxes for January?" }] } },
    ]);
  });

  it("is told again the day it promised to come back, once per answer of the person", async () => {
    const p = await aboutStop();
    const later = { what: "Decide about Invoices", lookAgainAt: "2027-01-05T09:00:00Z" };
    await p.report(p.ev, { ...about(p.thing.key), matters: [later] });
    await p.look();
    await ok(
      p.s.sam.request("POST", `/api/v1/conversations/${p.ev.conversation.id}/messages`, {
        body: "Tomorrow I'll tell you",
      }) as Promise<Res>,
    );
    await p.rows(
      "update app.messages set created_at='2027-01-04T13:10Z' where conversation_id=$1 and author_kind='user'",
      [p.ev.conversation.id],
    );
    await p.rows("update app.agent_turns set done_at=now() where done_at is null");
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    const [matter] = next.ev.turn.pulse.facts.matters;
    // Setting the matter for later in the same report does not take the promise back.
    await p.report(next.ev, {
      ...about(p.thing.key),
      matters: [{ id: matter.id, lookAgainAt: "2027-01-05T13:00:00Z" }],
    });
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "sent" });
    expect(await p.said()).toHaveLength(2);
    p.clock.set("2027-01-05T13:00:00Z");
    await p.report((await p.wake()).ev, about(p.thing.key));
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "told_before" });
  });

  it("is not told again because the agent set itself a time, when nobody answered", async () => {
    const p = await aboutStop();
    const later = { what: "Decide about Invoices", lookAgainAt: "2027-01-05T09:00:00Z" };
    await p.report(p.ev, { ...about(p.thing.key), matters: [later] });
    await p.look();
    p.clock.set("2027-01-05T09:00:00Z");
    await p.report((await p.wake()).ev, about(p.thing.key));
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "told_before" });
    expect(await p.said()).toHaveLength(1);
  });

  it("about something of the agent's own is told once per state, with nothing readable kept", async () => {
    const p = await aboutStop();
    const own = (state: string) => ({ message: "Ana waits.", about: [{ key: "mail-ana", state }] });
    await p.report(p.ev, own("asked twice"));
    await p.look();
    const told = await p.rows("select * from app.pulse_told");
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).not.toMatch(/mail-ana|asked twice/u);
    const next = async (at: string, state: string) => {
      p.clock.set(at);
      await p.report((await p.wake()).ev, own(state));
      await p.look();
      return (await last(p)).reason;
    };
    expect(await next("2027-01-05T09:00:00Z", "Asked twice")).toBe("told_before");
    expect(await next("2027-01-05T13:00:00Z", "cancelled")).toBe("sent");
  });

  it("is not sent about something that closed before the look, nor while the small model thought", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    await p.thing.restart();
    await p.look();
    expect(p.judge.asked).toEqual([]);
    expect(await last(p)).toMatchObject({ reason: "closed" });
    const other = await p.stopped("Reports", new Date("2027-01-05T08:00:00Z"));
    p.clock.set("2027-01-05T09:00:00Z");
    await p.report((await p.wake()).ev, about(other.key));
    p.judge.meanwhile = async () => {
      await other.restart();
    };
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
    expect(await last(p)).toMatchObject({ reason: "closed" });
    expect(await p.said()).toEqual([]);
  });

  it("is not sent when the person closed a matter meanwhile, and what it was about can still be told", async () => {
    const p = await aboutStop();
    await p.rows(
      `insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at,state,closed_at)
       values ($1,$2,$3,'Closed before',false,'2027-02-01','dropped','2027-01-04T12:00Z'),
              ($1,$2,$3,'Invoices',false,'2027-02-01','open',null)`,
      [p.s.orgA, p.s.samId, (await p.row()).id],
    );
    p.clock.set("2027-01-04T13:01:00Z");
    await p.rows("update app.pulse_wakes set created_at='2027-01-04T13:00Z'");
    await p.rows(
      "update app.pulse_matters set state='dropped',closed_at='2027-01-04T13:01Z' where state='open'",
    );
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    expect(await p.said()).toEqual([]);
    expect(await last(p)).toMatchObject({ state: "done", reason: "closed" });
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.facts.items).toMatchObject([{ key: p.thing.key, new: true }]);
    await p.report(next.ev, about(p.thing.key));
    await p.look();
    expect(await p.said()).toHaveLength(1);
  });

  it("nor when they marked one as done, unless it was the agent that closed it in this same report", async () => {
    const p = await aboutStop();
    const matter = async (what: string) => {
      const [made] = await p.rows(
        `insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at)
         values ($1,$2,$3,$4,false,'2027-02-01') returning id`,
        [p.s.orgA, p.s.samId, (await p.row()).id, what],
      );
      return made?.id as string;
    };
    const [theirs, its] = [await matter("Theirs"), await matter("Its own")];
    p.clock.set("2027-01-04T13:01:00Z");
    await p.report(p.ev, { ...about(p.thing.key), matters: [{ id: its, done: true }] });
    p.judge.meanwhile = async () => {
      await p.rows("update app.pulse_matters set state='done',closed_at='2027-01-04T13:01:30Z' where id=$1", [
        theirs,
      ]);
    };
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "closed" });
    expect(await p.said()).toEqual([]);
    p.judge.meanwhile = async () => {};
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    const closing = await matter("Its own again");
    p.clock.set("2027-01-05T09:01:00Z");
    await p.report(next.ev, { ...about(p.thing.key), matters: [{ id: closing, done: true }] });
    await p.look();
    expect(await p.said()).toHaveLength(1);
  });

  it("is not sent outside the person's hours, and the next wake knows", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    p.clock.set("2027-01-04T18:00:00Z");
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "outside_hours" });
    p.clock.set("2027-01-05T09:00:00Z");
    expect((await p.wake()).ev.turn.pulse.facts.messages).toMatchObject([{ fate: "outside_hours" }]);
    expect(await p.said()).toEqual([]);
  });

  it("over the day's limit is not sent, and two looks at once send one", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    await Promise.all([p.look(), p.look()]);
    await p.look();
    expect(await p.said()).toHaveLength(1);
    await p.rows(
      `update app.pulse_people set plan=jsonb_set(plan,'{messagesPerDay}','1'),wake_at='2027-01-04T14:00Z'`,
    );
    const other = await p.stopped("Reports");
    p.clock.set("2027-01-04T14:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.messagesLeft).toBe(0);
    await p.report(next.ev, about(other.key));
    await p.look();
    expect(await last(p)).toMatchObject({ reason: "limit" });
    expect(await p.said()).toHaveLength(1);
  });

  it("is asked about once: a look that comes meanwhile never sends what the answer holds back", async () => {
    const p = await aboutStop();
    p.judge.second_look = "wait";
    // A small model answers one question once: whoever asks it again gets nothing.
    p.judge.meanwhile = async () => {
      p.judge.second_look = null;
      p.judge.meanwhile = async () => {};
      await p.look();
      p.judge.second_look = "wait";
    };
    await p.report(p.ev, about(p.thing.key));
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
    expect(await p.said()).toEqual([]);
    expect(await last(p)).toMatchObject({ reason: "held", verdict: "wait" });
  });

  it("whose question was lost in a crash goes out with a later look", async () => {
    const p = await aboutStop();
    p.judge.meanwhile = async () => {
      throw new Error("the server stopped");
    };
    await p.report(p.ev, about(p.thing.key));
    await expect(p.look()).rejects.toThrow("the server stopped");
    p.judge.meanwhile = async () => {};
    p.judge.second_look = null;
    await p.look();
    expect(await last(p)).toMatchObject({ state: "reported" });
    p.clock.set("2027-01-04T13:10:00Z");
    await p.look();
    expect(await p.said()).toHaveLength(1);
    expect(await last(p)).toMatchObject({ reason: "sent", verdict: "unchecked" });
  });

  it("does not leave once the company switched Pulse off or the person stopped the turn", async () => {
    const p = await aboutStop();
    await p.report(p.ev, about(p.thing.key));
    await p.company(false);
    await p.look();
    expect(await last(p)).toMatchObject({ state: "cancelled", reason: "switched_off" });
    await p.company(true);
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    await p.report(next.ev, about(p.thing.key));
    p.judge.meanwhile = async () => {
      await p.rows("update app.agent_turns set stopped_at=now() where event_id=$1", [next.ev.eventId]);
    };
    await p.look();
    expect(await last(p)).toMatchObject({ state: "cancelled", reason: "person" });
    expect(await p.said()).toEqual([]);
    expect((await p.row()).failures).toBe(0);
  });
});

describe("outside words", () => {
  it("mark the chat before the message exists, and every wake that reads it", async () => {
    const p = await aboutStop();
    expect(p.ev.turn).toMatchObject({ pulse: { cause: "planned" } });
    const marks = async () => ({
      wake: (await last(p)).tainted,
      chat: (
        await p.rows("select tainted from app.agent_chats where conversation_id=$1", [p.ev.conversation.id])
      )[0]?.tainted,
    });
    expect(await marks()).toEqual({ wake: false, chat: false });
    await p.rows("update app.agent_turns set tainted=true where event_id=$1", [p.ev.eventId]);
    await p.report(p.ev, { ...about(p.thing.key), matters: [{ what: "Ask Ana" }] });
    await p.look();
    expect(await marks()).toEqual({ wake: true, chat: true });
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    expect((await last(p)).tainted).toBe(true);
    const [turn] = await p.rows("select tainted from app.agent_turns where event_id=$1", [next.ev.eventId]);
    expect(turn).toEqual({ tainted: true });
  });
});

describe("what it keeps in mind", () => {
  it("comes back at its time, inside the person's hours, and can be changed and closed", async () => {
    const p = await aboutStop();
    await p.report(p.ev, {
      matters: [
        { what: "Ask Ana about the budget", why: "They wait for it", lookAgainAt: "2027-01-04T23:00:00Z" },
        { what: "Too soon", lookAgainAt: "2027-01-04T13:01:00Z" },
        { what: "No time" },
      ],
    });
    const matters = () => p.rows("select * from app.pulse_matters order by id");
    const at = (m?: Json) => (m?.look_at ? (m.look_at as Date).toISOString() : null);
    const [ana, soon, never] = await matters();
    expect([at(ana), at(soon), at(never)]).toEqual([
      "2027-01-05T09:00:00.000Z",
      "2027-01-04T13:30:00.000Z",
      null,
    ]);
    // Nothing planned and nothing new: the matter wakes it.
    p.clock.set("2027-01-04T13:30:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.facts.matters).toHaveLength(3);
    await p.report(next.ev, {
      matters: [
        { id: ana?.id, lookAgainAt: null, what: "Ask Ana" },
        { id: soon?.id, done: true },
        { id: "0199a6f0-0000-7000-8000-00000000d198", what: "Somebody else's" },
      ],
    });
    expect(await matters()).toMatchObject([
      { what: "Ask Ana", why: "They wait for it", look_at: null, state: "open" },
      { state: "done" },
      { what: "No time", state: "open" },
    ]);
  });

  it("is fifty things at most: one more waits until another is closed", async () => {
    const p = await aboutStop();
    await p.rows(
      `insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at)
       select organization_id,user_id,id,'Old '||n,false,'2027-02-01' from app.pulse_people, generate_series(1,49) n
       where user_id=$1`,
      [p.s.samId],
    );
    await p.report(p.ev, { matters: [{ what: "Fits" }, { what: "Does not fit" }] });
    const open = () => p.rows("select id,what from app.pulse_matters where state='open'");
    expect(await open()).toHaveLength(50);
    expect((await open()).map((m) => m.what)).not.toContain("Does not fit");
    p.clock.set("2027-01-05T09:00:00Z");
    const next = await p.wake();
    const [old] = await open();
    await p.report(next.ev, { matters: [{ id: old?.id, done: true }, { what: "Fits now" }] });
    expect((await open()).map((m) => m.what)).toContain("Fits now");
    expect(await open()).toHaveLength(50);
  });
});

describe("a wake that does not end well", () => {
  it("counts as failed without a report, and three in a row rest until the next day and say it once", async () => {
    const p = humanPulse(f);
    await p.introduced();
    for (const at of ["13:00", "13:10", "13:20"]) {
      p.clock.set(`2027-01-04T${at}:00Z`);
      await p.rows("update app.pulse_people set wake_at=$1", [p.clock.now()]);
      const { ev } = await p.wake();
      await p.done(ev);
      expect(await last(p)).toMatchObject({ state: "failed", reason: "no_report" });
    }
    expect(await p.said()).toHaveLength(1);
    expect(await p.row()).toMatchObject({ failures: 3, wake_at: new Date("2027-01-05T09:00:00Z") });
    p.clock.set("2027-01-04T15:00:00Z");
    await p.stopped("Invoices");
    p.judge.first_read = "now";
    await p.look();
    expect(await p.wakes()).toHaveLength(3);
    p.clock.set("2027-01-05T09:00:00Z");
    await p.report((await p.wake()).ev);
    expect((await p.row()).failures).toBe(0);
    expect(await p.said()).toHaveLength(1);
  });

  it("is the person's decision when they stop it, and takes no report afterwards", async () => {
    const p = await aboutStop();
    await p.done(p.ev, "stopped");
    expect(await last(p)).toMatchObject({ state: "cancelled", reason: "person" });
    expect((await p.row()).failures).toBe(0);
    const late = await p.s.cell("/pulse-reports", { eventId: p.ev.eventId, agentId: p.ev.agent.id });
    expect(late.body?.ok).not.toBe(true);
  });
});

describe("something new", () => {
  it("wakes the agent only when the small model says now, and is asked about once", async () => {
    const p = humanPulse(f);
    await p.introduced();
    p.clock.set("2027-01-04T10:00:00Z");
    const one = await p.stopped("Invoices");
    await p.look();
    expect(p.judge.asked).toMatchObject([
      {
        input: {
          ask: "first_read",
          localTime: "Monday 2027-01-04 10:00",
          nextPlanned: "Monday 2027-01-04 13:00",
          items: [{ key: one.key, new: true }],
        },
      },
    ]);
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
    expect(await p.wakes()).toEqual([]);
    p.judge.first_read = "now";
    p.clock.set("2027-01-04T10:30:00Z");
    await p.stopped("Reports");
    const { ev } = await p.wake();
    expect(ev.turn.pulse.cause).toBe("news");
    expect(ev.turn.pulse.facts.items).toHaveLength(2);
  });

  it("lets the small model read how a new message begins, never whole, never a secret and never stored", async () => {
    const p = humanPulse(f);
    await p.introduced();
    await p.rows("delete from app.notifications");
    const dm = await ok(
      p.s.alex.request("POST", "/api/v1/dms", {
        participants: [{ kind: "user", id: p.s.samId }],
      }) as Promise<Res>,
    );
    const texts = [`I need your ok before 12:00. ${"And more. ".repeat(60)}`, `The key is ${secret}`];
    for (const body of texts)
      await p.rows(
        `with m as (insert into app.messages(organization_id,conversation_id,author_kind,author_id,body,seq,created_at)
           select $1,$2,'user',$3,$4,coalesce(max(seq),0)+1,'2027-01-04T09:55Z' from app.messages where conversation_id=$2 returning id)
         insert into app.notifications(organization_id,user_id,kind,conversation_id,message_id,actor_kind,actor_id,created_at)
           select $1,$5,'dm',$2,id,'user',$3,'2027-01-04T09:55Z' from m`,
        [p.s.orgA, dm.id, p.s.alexId, body, p.s.samId],
      );
    p.clock.set("2027-01-04T10:00:00Z");
    await p.look();
    const items = ((p.judge.asked[0]?.input ?? {}) as Json).items as Json[];
    const words = items.map((i: Json) => i.words).sort();
    expect(words).toHaveLength(2);
    expect(JSON.stringify(words)).not.toContain(secret);
    const begins = words.find((w: string) => w.startsWith("I need"));
    expect(begins).toMatch(/^I need your ok before 12:00\./u);
    expect(begins.length).toBeLessThanOrEqual(240);
    const { id } = await p.row();
    for (const table of ["pulse_people", "pulse_wakes", "audit_events"])
      expect(JSON.stringify(await p.rows(`select * from app.${table}`)), `${table} of ${id}`).not.toContain(
        "your ok before",
      );
  });

  it("stops asking at the day's limit and never wakes when nobody could be asked", async () => {
    const p = humanPulse(f);
    await p.introduced();
    p.judge.first_read = null;
    p.clock.set("2027-01-04T10:00:00Z");
    await p.stopped("Invoices");
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
    expect(await p.wakes()).toEqual([]);
    await p.rows("update app.pulse_people set reads=20");
    p.clock.set("2027-01-04T10:30:00Z");
    await p.stopped("Reports");
    await p.look();
    expect(p.judge.asked).toHaveLength(1);
  });
});
