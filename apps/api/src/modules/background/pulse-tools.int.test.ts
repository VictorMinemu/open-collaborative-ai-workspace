import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, CHAT_CONSENT_HEADER, PULSE_MORE_WAIT_DAYS } from "@ocw/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { type Json, ok, type Res } from "../../testing-sandbox";
import { humanPulse } from "./testing-human-pulse";

/**
 * ADR-0198: what the person says about their own Pulse, on real PostgreSQL. Less applies at once, whatever the turn read;
 * more is a change of settings, and in a chat that holds outside content only the tap on its card accepts it.
 */
const f = useBackground();
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(true);
  await p.tick();
  await p.rows("delete from app.automations where run_as_user_id=$1", [p.s.samId]);
  // Each case is another person's day: what an earlier one proposed or declined does not count.
  await p.rows("delete from app.settings_proposals where requested_by=$1", [p.s.samId]);
  await p.rows("delete from app.agent_usage_daily");
});

const taint = (ev: Json) =>
  humanPulse(f).rows("update app.agent_turns set tainted=true where event_id=$1", [ev.eventId]);
const tainted = async (ev: Json) =>
  (await humanPulse(f).rows("select tainted from app.agent_turns where event_id=$1", [ev.eventId]))[0]
    ?.tainted;
/** Sam writes to Nova, in their usual chat unless said otherwise. */
const says = (body: string, chat = f.get().dm): Promise<Json> => {
  const { s, actor } = humanPulse(f);
  return s.turnOf(s.sam, chat, actor.agentId, { body });
};
const post = (path: string, ev: Json, body: object, headers = {}): Promise<Res> =>
  humanPulse(f).s.cell(path, { eventId: ev.eventId, agentId: ev.agent.id, ...body }, undefined, headers);
const less = async (ev: Json, what: object) => ok(post("/pulse", ev, { action: "less", less: what }));
const read = async (ev: Json) => ok(post("/pulse", ev, { action: "read" }));
const change = (values: object, op = "me.pulse") => ({ action: "change", changes: [{ op, values }] });
/** As the plugin sends it when the model says that the person's last message allows the call. */
const allowed = (ev: Json) => ({ [CHAT_CONSENT_HEADER]: `${ev.eventId};current;once` });

/** The chat of Pulse once a message told them what other people wrote. */
async function markedChat() {
  const p = humanPulse(f);
  const { ev } = await p.wake();
  await p.report(ev);
  await p.done(ev);
  const chat = ev.conversation.id as string;
  await p.rows("update app.agent_chats set tainted=true where conversation_id=$1", [chat]);
  return { ...p, chat };
}

it("takes no organization tool's place on a full turn, with mini apps or without, clean or not", async () => {
  const p = humanPulse(f);
  await p.introduced();
  const { orgA, samId } = p.s;
  const server = randomUUID();
  const names = Array.from({ length: 140 }, (_, i) => `mbulkbulk__t${String(i).padStart(3, "0")}`);
  await p.rows(
    `insert into app.mcp_servers (id,organization_id,name,safe_name,transport,url,status,auth_mode,personal_allowed)
     values ($1,$2,'Bulk','mbulkbulk','streamable-http','https://bulk.example.test/mcp','ready','org_secret',true)`,
    [server, orgA],
  );
  await p.rows(
    `insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name,read_only)
     select $1,$2,substr(n,12),n,true from unnest($3::text[]) n`,
    [orgA, server, names],
  );
  await p.rows(
    `insert into app.bot_tool_grants (organization_id,agent_id,source_kind,source_id,tool_name,created_by)
     select $1,$2,'mcp',$3,n,$4 from unnest($5::text[]) n`,
    [orgA, p.actor.agentId, server, samId, names],
  );
  const apps = [BUILTIN_TOOLS.appDraft, BUILTIN_TOOLS.apps, BUILTIN_TOOLS.appData] as string[];
  const turnOf = async () => {
    const ev = await says("¿qué tienes?");
    await p.done(ev);
    return ev.turn as { tools: string[]; withheld?: Json[] };
  };
  try {
    for (const off of [false, true]) {
      if (off)
        await p.rows(
          "insert into app.permission_rules (organization_id,subject_kind,subject_id,permission,effect) values ($1,'user',$2,'mini_app.use','deny')",
          [orgA, samId],
        );
      for (const marked of [false, true]) {
        await p.rows("update app.agent_chats set tainted=$2 where conversation_id=$1", [f.get().dm, marked]);
        const at = `apps off ${off}, marked ${marked}`;
        const withIt = await turnOf();
        const [mine] = await p.rows("select to_jsonb(x) as x from app.pulse_people x where user_id=$1", [
          samId,
        ]);
        await p.rows("delete from app.pulse_people where user_id=$1", [samId]);
        const without = await turnOf();
        await p.rows(
          "insert into app.pulse_people select * from jsonb_populate_record(null::app.pulse_people,$1)",
          [JSON.stringify(mine?.x)],
        );
        const catalog = (t: { tools: string[] }) => t.tools.filter((n) => names.includes(n));
        expect(withIt.tools, at).toContain(BUILTIN_TOOLS.pulse);
        expect(without.tools, at).not.toContain(BUILTIN_TOOLS.pulse);
        expect(catalog(without).length, at).toBeGreaterThan(0);
        expect(catalog(withIt), at).toEqual(catalog(without));
        expect(
          (withIt.withheld ?? []).filter((w) => w.reason === "turn_full"),
          at,
        ).toEqual([]);
        // The place it uses: these three never stand together, so one of theirs is free.
        expect(withIt.tools.filter((n) => apps.includes(n)).length, at).toBeLessThan(apps.length);
      }
    }
  } finally {
    await p.rows("delete from app.permission_rules where permission='mini_app.use' and subject_id=$1", [
      samId,
    ]);
    await p.rows("update app.agent_chats set tainted=false where conversation_id=$1", [f.get().dm]);
    await p.rows("delete from app.bot_tool_grants where source_id=$1", [server]);
    await p.rows("delete from app.mcp_servers where id=$1", [server]);
  }
});

describe("less", () => {
  it("applies at once in the turn that has just read a mail, and is audited without values", async () => {
    const p = humanPulse(f);
    await p.introduced();
    const ev = await says("escríbeme menos, y hoy ya no");
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.pulse);
    await taint(ev);
    expect(await less(ev, { messagesPerDay: 2, pauseUntil: "2027-01-06" })).toMatchObject({
      ok: true,
      action: "less",
      pulse: { state: "on", pausedUntil: "2027-01-06" },
    });
    expect(await p.row()).toMatchObject({ decided_by: "person", plan: { messagesPerDay: 2 } });
    const [event] = await p.rows(
      "select user_id,agent_id,metadata from app.audit_events where action='background.pulse_changed' order by occurred_at desc, id desc limit 1",
    );
    expect(event).toMatchObject({
      user_id: p.s.samId,
      agent_id: p.actor.agentId,
      metadata: { state: "on" },
    });
    expect([...(event as Json).metadata.changed].sort()).toEqual(["messagesPerDay", "pauseUntil"]);
    expect(JSON.stringify(event?.metadata)).not.toContain("2027");
  });

  it("a pause keeps it quiet until its day, whatever happens meanwhile", async () => {
    const p = humanPulse(f);
    await p.introduced();
    await less(await says("no me escribas hasta el miércoles"), { pauseUntil: "2027-01-06" });
    await p.stopped("Invoices");
    for (const at of ["2027-01-04T13:00:00Z", "2027-01-05T09:00:00Z", "2027-01-05T13:00:00Z"]) {
      p.clock.set(at);
      await p.look();
    }
    expect(await p.wakes()).toEqual([]);
    p.clock.set("2027-01-06T09:00:00Z");
    expect((await p.wake()).ev.turn.pulse.facts.items).toHaveLength(1);
  });

  it("refuses what is not less, and changes nothing", async () => {
    const p = humanPulse(f);
    await p.introduced();
    const ev = await says("cámbialo");
    const before = await p.row();
    for (const [what, code] of [
      [{ messagesPerDay: 6 }, "not_less"],
      [{ days: [1, 6] }, "not_less"],
      [{ end: "20:00" }, "not_less"],
      // Less of one thing does not carry more of another.
      [{ messagesPerDay: 1, end: "20:00" }, "not_less"],
      [{ start: "17:00" }, "invalid_hours"],
      [{ pauseUntil: "2027-01-04" }, "invalid_day"],
      [{ pauseUntil: "2028-01-04" }, "invalid_day"],
      [{ close: [randomUUID()] }, "matter_not_found"],
    ] as const)
      expect(await less(ev, what), JSON.stringify(what)).toMatchObject({ ok: false, code });
    expect(await p.row()).toEqual(before);
    expect((await less(ev, { pauseUntil: "2027-01-08" })).ok).toBe(true);
    // An earlier day would bring it back sooner.
    expect(await less(ev, { pauseUntil: "2027-01-06" })).toMatchObject({ code: "not_less" });
  });

  it("a stop ends the wake at work and the message that waits, and holds until they turn it on", async () => {
    const p = humanPulse(f);
    await p.introduced();
    p.clock.set("2027-01-04T13:00:00Z");
    const thing = await p.stopped("Invoices");
    const wake = await p.wake();
    await p.report(wake.ev, { message: "Invoices stopped.", about: [{ key: thing.key }] });
    const ev = await says("no me escribas más");
    expect(await less(ev, { stop: true })).toMatchObject({ pulse: { state: "off" } });
    await p.look();
    expect(await p.said()).toEqual([]);
    expect((await p.wakes()).at(-1)).toMatchObject({ state: "cancelled", reason: "switched_off" });
    p.clock.set("2027-01-05T09:00:00Z");
    await p.tick();
    expect(await p.row()).toMatchObject({ state: "off", decided_by: "person", look_at: null });
    expect(await less(ev, { messagesPerDay: 1 })).toMatchObject({ code: "pulse_off" });
  });
});

describe("a read", () => {
  it("says what the agent has on its mind, and marks the turn only when some of it comes from outside", async () => {
    const p = humanPulse(f);
    const { ev: woken } = await p.wake();
    await p.report(woken, { matters: [{ what: "The offer to Ana", why: "They wait for it" }] });
    await p.done(woken);
    const first = await says("¿qué tienes en la cabeza?");
    expect(await read(first)).toMatchObject({
      outside: false,
      pulse: { state: "waiting", matters: [{ what: "The offer to Ana", why: "They wait for it" }] },
    });
    expect(await tainted(first)).toBe(false);
    await p.rows("update app.pulse_matters set tainted=true");
    const second = await says("¿y ahora?");
    expect(await read(second)).toMatchObject({ outside: true });
    expect(await tainted(second)).toBe(true);
    // What the turn may still do follows from the mark, as after any mail.
    const setting = await ok(post("/settings", second, change({ digestEnabled: true }, "me.daily_summary")));
    expect(setting).toMatchObject({ ok: false });
  });

  it("never says that it wrote what the platform held back", async () => {
    const p = humanPulse(f);
    await p.introduced();
    p.clock.set("2027-01-04T13:00:00Z");
    p.judge.second_look = "wait";
    const { key } = await p.stopped("Invoices");
    await p.report((await p.wake()).ev, { message: "Invoices stopped.", about: [{ key }] });
    await p.look();
    expect((await p.wakes()).at(-1)).toMatchObject({ reason: "held" });
    expect((await read(await says("Why did you write to me?"))).pulse.messages).toEqual([]);
  });

  it("says that a draft is missing when it has gaps or does not fit, so that no other chat takes it for whole", async () => {
    const p = humanPulse(f);
    await p.introduced();
    const at = async (when: string, draft: string | null, gaps: string[] = []) => {
      p.clock.set(when);
      const { key } = await p.stopped(when);
      await p.report((await p.wake()).ev, { message: "Shall I send it?", draft, gaps, about: [{ key }] });
      await p.look();
      return (await read(await says("What did you write to me?"))).pulse.messages[0];
    };
    expect(await at("2027-01-04T13:00:00Z", "Hi Ana, on [day].", ["[day]"])).toMatchObject({
      text: "Shall I send it?",
      draft: "left_out",
    });
    expect(await at("2027-01-05T09:00:00Z", "x".repeat(1_300))).toMatchObject({
      text: "Shall I send it?",
      draft: "left_out",
    });
    expect(await at("2027-01-06T09:00:00Z", "Hi Ana, on Friday.")).toMatchObject({
      text: "Shall I send it?\n\nHi Ana, on Friday.",
      draft: "whole",
    });
    expect(await at("2027-01-07T09:00:00Z", null)).toMatchObject({ text: "Shall I send it?", draft: null });
  });

  it("is the person's alone: not a team bot's, and never another person's matter", async () => {
    const p = humanPulse(f);
    const scout = await p.s.turnOf(p.s.sam, p.s.samDm);
    expect(scout.turn.tools).not.toContain(BUILTIN_TOOLS.pulse);
    expect(await read(scout)).toMatchObject({ ok: false, code: "not_in_turn" });
    const [other] = await p.rows(
      `insert into app.pulse_people(organization_id,user_id,state,decided_by,plan)
       select organization_id,$2,'off','person',plan from app.pulse_people where user_id=$1 returning id`,
      [p.s.samId, p.s.alexId],
    );
    const [matter] = await p.rows(
      `insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at)
       values ($1,$2,$3,'ALEX ONLY',false,'2027-02-01') returning id`,
      [p.s.orgA, p.s.alexId, other?.id],
    );
    const ev = await says("¿qué tienes?");
    expect(JSON.stringify(await read(ev))).not.toContain("ALEX ONLY");
    expect(await less(ev, { close: [matter?.id] })).toMatchObject({ code: "matter_not_found" });
    expect(await p.rows("select state from app.pulse_matters where id=$1", [matter?.id])).toEqual([
      { state: "open" },
    ]);
  });

  it("is not offered once the company switched it off", async () => {
    const p = humanPulse(f);
    await p.company(false);
    const ev = await says("hola");
    expect(ev.turn.tools).not.toContain(BUILTIN_TOOLS.pulse);
    expect(await read(ev)).toMatchObject({ ok: false, code: "not_in_turn" });
  });
});

describe("a matter the person closes", () => {
  it("is not told again, the agent knows it, and it is forgotten after 30 days", async () => {
    const p = humanPulse(f);
    const { ev: woken } = await p.wake();
    await p.report(woken, { matters: [{ what: "The offer to Ana" }, { what: "The budget" }] });
    await p.done(woken);
    const ev = await says("lo de Ana olvídalo");
    const { matters } = (await read(ev)).pulse;
    const ana = matters.find((m: Json) => m.what === "The offer to Ana");
    expect(await less(ev, { close: [ana.id] })).toMatchObject({ ok: true });
    await p.introduced();
    p.clock.set("2027-01-04T13:00:00Z");
    const next = await p.wake();
    expect(next.ev.turn.pulse.facts).toMatchObject({
      matters: [{ what: "The budget" }],
      closed: ["The offer to Ana"],
    });
    // The agent cannot open it again by its id.
    await p.report(next.ev, { matters: [{ id: ana.id, what: "The offer to Ana, again" }] });
    await p.done(next.ev);
    const state = async () =>
      (await p.rows("select what,state from app.pulse_matters order by id")) as { what: string }[];
    expect(await state()).toEqual([
      { what: "The offer to Ana", state: "dropped" },
      { what: "The budget", state: "open" },
    ]);
    await p.rows("update app.pulse_matters set closed_at='2026-12-01' where state='dropped'");
    p.clock.set("2027-01-05T09:00:00Z");
    expect((await p.wake()).ev.turn.pulse.facts.closed).toEqual([]);
    expect(await state()).toEqual([{ what: "The budget", state: "open" }]);
  });
});

describe("more, in a clean chat", () => {
  it("is what the person asked for, applied with their words", async () => {
    const p = humanPulse(f);
    await p.introduced();
    const ev = await says("escríbeme hasta ocho veces al día");
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.settings);
    const { settings } = await ok(post("/settings", ev, { action: "read", area: "me" }));
    // The one that writes to them: no interval, no follow-ups and no daily cost to talk about.
    expect(settings.current.pulse).toEqual({
      kind: "person",
      enabled: true,
      when: "Monday to Friday, 09:00–17:00 (UTC), up to 5 messages a day",
      pausedUntil: null,
    });
    const out = await ok(post("/settings", ev, change({ messagesPerDay: 8 }), allowed(ev)));
    expect(out).toMatchObject({ status: "applied" });
    const [receipt] = await p.rows(
      "select c.fields from app.approval_requests r join app.message_cards c on c.message_id=r.card_message_id where r.id=$1",
      [out.approvalId],
    );
    expect(JSON.stringify(receipt?.fields)).toContain("Writes to you");
    expect((await p.row()).plan.messagesPerDay).toBe(8);
    const again = await says("mira cada media hora");
    expect(await ok(post("/settings", again, change({ intervalMinutes: 30 })))).toMatchObject({
      code: "not_this_pulse",
    });
  });

  it("new hours do not end a pause, and turning it on does", async () => {
    const p = humanPulse(f);
    await p.introduced();
    const paused = async () =>
      (
        await p.rows("select paused_until::text as day from app.pulse_people where user_id=$1", [p.s.samId])
      )[0]?.day;
    await less(await says("esta semana no"), { pauseUntil: "2027-01-11" });
    const hours = await says("mejor hasta las ocho");
    await ok(post("/settings", hours, change({ end: "20:00" }), allowed(hours)));
    expect((await p.row()).plan.end).toBe("20:00");
    expect(await paused()).toBe("2027-01-11");
    const on = await says("vuelve ya");
    await ok(post("/settings", on, change({ enabled: true }), allowed(on)));
    expect(await paused()).toBeNull();
  });

  it("turns it on again after a stop, and only then", async () => {
    const p = humanPulse(f);
    await p.introduced();
    await less(await says("para"), { stop: true });
    const hours = await says("de 10 a 12");
    expect(await ok(post("/settings", hours, change({ start: "10:00", end: "12:00" })))).toMatchObject({
      code: "pulse_off",
    });
    const on = await says("vuelve a escribirme");
    expect(await ok(post("/settings", on, change({ enabled: true }), allowed(on)))).toMatchObject({
      status: "applied",
    });
    // It has not written to them yet, so it starts by saying who it is.
    expect(await p.row()).toMatchObject({ state: "waiting", decided_by: "person" });
  });
});

describe("more, where outside content was read (the exception to ADR-0161)", () => {
  const more = { messagesPerDay: 8 };

  it("takes a change of Pulse and nothing else, and in no other marked chat", async () => {
    const p = await markedChat();
    const ev = await says("escríbeme más", p.chat);
    expect(ev.turn.tainted).toBe(true);
    expect(ev.turn.tools).toEqual(
      expect.arrayContaining([BUILTIN_TOOLS.pulse, BUILTIN_TOOLS.settings] as string[]),
    );
    // As in any chat with marks from before (ADR-0181): a yes there may only start a session, never accept this change.
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.approvalAnswer);
    expect(ev.turn.tools).not.toContain(BUILTIN_TOOLS.automationManage);
    const both = {
      action: "change",
      changes: [...change(more).changes, { op: "me.daily_summary", values: { digestEnabled: true } }],
    };
    for (const body of [
      change({ digestEnabled: true }, "me.daily_summary"),
      both,
      { action: "read", area: "me" },
    ])
      expect(await ok(post("/settings", ev, body)), JSON.stringify(body)).toMatchObject({ ok: false });
    // The same words in their usual chat after a mail: the server refuses, whatever tools the turn has.
    const dm = await says("escríbeme más");
    await taint(dm);
    expect(await ok(post("/settings", dm, change(more), allowed(dm)))).toMatchObject({ ok: false });
    expect(await p.rows("select 1 from app.settings_proposals where requested_by=$1", [p.s.samId])).toEqual(
      [],
    );
    expect(await ok(post("/settings", ev, change(more)))).toMatchObject({ ok: true, status: "proposed" });
  });

  it("is always a card with the platform's own values, and a yes in the chat never replaces the tap", async () => {
    const p = await markedChat();
    const ev = await says("sí, escríbeme hasta ocho veces", p.chat);
    const out = await ok(post("/settings", ev, change(more), allowed(ev)));
    expect(out).toMatchObject({ status: "proposed" });
    expect((await p.row()).plan.messagesPerDay).toBe(5);
    const [card] = await p.rows(
      "select c.fields from app.approval_requests r join app.message_cards c on c.message_id=r.card_message_id where r.id=$1",
      [out.approvalId],
    );
    expect(JSON.stringify(card?.fields)).toContain("up to 5 messages a day");
    expect(JSON.stringify(card?.fields)).toContain("up to 8 messages a day");
    const yes = await says("sí, adelante", p.chat);
    expect(await ok(post("/approvals/answer", yes, { outcome: "approved" }, allowed(yes)))).toMatchObject({
      ok: false,
    });
    expect((await p.row()).plan.messagesPerDay).toBe(5);
    const detail = await ok(p.s.sam.request("GET", `/api/v1/approvals/${out.approvalId}`) as Promise<Res>);
    await ok(
      p.s.sam.request("POST", `/api/v1/approvals/${out.approvalId}/decision`, {
        outcome: "approved",
        actionHash: detail.actionHash,
      }) as Promise<Res>,
    );
    expect((await p.row()).plan.messagesPerDay).toBe(8);
  });

  it("has one card open, and none for some days after a no or a card nobody answered", async () => {
    const p = await markedChat();
    const propose = async (messagesPerDay: number) =>
      ok(post("/settings", await says("más", p.chat), change({ messagesPerDay })));
    const first = await propose(8);
    expect(await propose(9)).toMatchObject({ ok: false, code: "card_open" });
    const detail = await ok(p.s.sam.request("GET", `/api/v1/approvals/${first.approvalId}`) as Promise<Res>);
    await ok(
      p.s.sam.request("POST", `/api/v1/approvals/${first.approvalId}/decision`, {
        outcome: "denied",
        actionHash: detail.actionHash,
      }) as Promise<Res>,
    );
    expect(await propose(9)).toMatchObject({ ok: false, code: "declined_lately" });
    const back = (days: number) => `now() - interval '${days} days'`;
    await p.rows(
      `update app.approval_requests set decided_at=${back(PULSE_MORE_WAIT_DAYS + 1)} where id=$1`,
      [first.approvalId],
    );
    const second = await propose(9);
    expect(second).toMatchObject({ status: "proposed" });
    // Nobody answered it: the same as a no.
    await p.rows(`update app.approval_requests set expires_at=${back(1)} where id=$1`, [second.approvalId]);
    expect(await propose(10)).toMatchObject({ code: "declined_lately" });
    // Less works all the same, and what they ask for in a clean chat is theirs to decide.
    expect((await less(await says("menos", p.chat), { messagesPerDay: 1 })).ok).toBe(true);
    const clean = await says("escríbeme hasta tres veces");
    expect(await ok(post("/settings", clean, change({ messagesPerDay: 3 }), allowed(clean)))).toMatchObject({
      status: "applied",
    });
  });
  // The fourth condition, never in a wake, is in pulse-turn.int.test.ts with every other route a wake is refused.
});
