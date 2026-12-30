import { beforeEach, describe, expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { type Json, ok, type Res } from "../../testing-sandbox";
import { humanPulse } from "./testing-human-pulse";

/** ADR-0198: the person's page of Pulse, its standing card and its pop-up, on real PostgreSQL. */
const f = useBackground();
beforeEach(async () => {
  const p = humanPulse(f);
  await p.reset();
  await p.company(true);
});

const path = (agentId: string) => `/api/v1/background/${agentId}/pulse/mine`;
const HOURS = { days: [1, 2, 3], start: "08:00", end: "20:00", timeZone: "UTC", messagesPerDay: 10 };
function page() {
  const p = humanPulse(f);
  const read = () => ok(p.s.sam.request("GET", path(p.actor.agentId)) as Promise<Res>);
  const put = (version: number, change: object) =>
    p.s.sam.request("PUT", path(p.actor.agentId), { version, change }) as Promise<Res>;
  const change = async (what: object) => ok(put((await read()).pulse.version, what));
  return { ...p, read, put, change };
}
/** Past its introduction, with its chat and card. */
async function spoken() {
  const p = page();
  await p.tick();
  const { ev } = await p.wake();
  await p.report(ev, { message: "I will write here.", about: [{ key: "introduction" }] });
  await p.look();
  await p.done(ev);
  return { ...p, ev };
}
const card = async (p: { rows(q: string, a?: unknown[]): Promise<Json[]>; row(): Promise<Json> }) =>
  (
    await p.rows("select fields,version from app.message_cards where message_id=$1", [
      (await p.row()).card_message_id,
    ])
  )[0] as Json;

describe("the page", () => {
  it("says what is missing, in the order in which it is solved", async () => {
    const p = page();
    expect(await p.read()).toEqual({ missing: "soon", pulse: null });
    await p.rows("update app.person_preferences set time_zone=null where user_id=$1", [p.s.samId]);
    expect((await p.read()).missing).toBe("time_zone");
    await p.rows(
      "insert into app.agent_onboarding(organization_id,agent_id,owner_user_id,status,conversation_id) values ($1,$2,$3,'running',$4)",
      [p.s.orgA, p.actor.agentId, p.s.samId, f.get().dm],
    );
    expect((await p.read()).missing).toBe("interview");
    await p.company(false);
    expect((await p.read()).missing).toBe("company_off");
  });

  it("shows what it wrote, what it has on its mind and its next moment, and nothing it held back", async () => {
    const p = await spoken();
    p.judge.second_look = "wait";
    p.clock.set("2027-01-04T13:00:00Z");
    const { ev } = await p.wake();
    await p.report(ev, {
      message: "Not now",
      about: [{ key: "own" }],
      matters: [{ what: "The offer to Ana", why: "They wait for it" }],
    });
    await p.look();
    const { pulse } = await p.read();
    expect(pulse).toMatchObject({
      state: "on",
      agent: { id: p.actor.agentId },
      pausedUntil: null,
      matters: [{ what: "The offer to Ana" }],
      messages: [{ text: "I will write here.", fate: "unseen" }],
    });
    expect(pulse.conversationId).toBe(ev.conversation.id);
    expect(Date.parse(pulse.next)).toBeGreaterThan(p.clock.now().getTime());
    expect(JSON.stringify(pulse)).not.toContain("Not now");
  });

  it("applies more and less with one press, also after a no in the chat, and says so on the card", async () => {
    const p = await spoken();
    await p.rows("update app.agent_chats set tainted=true where conversation_id=$1", [
      (await p.row()).conversation_id,
    ]);
    const before = await card(p);
    expect(before.fields[0].value).toContain("up to 5 messages a day");
    expect((await p.change({ kind: "hours", ...HOURS })).pulse.plan).toMatchObject(HOURS);
    const after = await card(p);
    expect(after.fields[0].value).toContain("08:00–20:00 (UTC), up to 10 messages a day");
    expect(after.version).toBeGreaterThan(before.version);

    expect((await p.change({ kind: "pause", until: "2027-01-06" })).pulse).toMatchObject({
      pausedUntil: "2027-01-06",
      next: null,
    });
    expect((await card(p)).fields[0].value).toMatch(/^Paused until 2027-01-06/u);
    expect((await p.change({ kind: "pause", until: null })).pulse.pausedUntil).toBeNull();
    expect((await p.change({ kind: "off" })).pulse).toMatchObject({ state: "off", next: null });
    expect((await card(p)).fields[0].value).toBe("Off until you turn it on");
    expect((await p.change({ kind: "on" })).pulse).toMatchObject({ state: "on", plan: HOURS });
    const audit = await p.rows(
      "select actor_kind,metadata from app.audit_events where action='background.pulse_changed' order by occurred_at desc,id desc limit 5",
    );
    expect(audit.every((a) => a.actor_kind === "user")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("20:00");
  });

  it("closes a matter, and refuses an old screen, a wrong day and hours while it is off", async () => {
    const p = await spoken();
    p.clock.set("2027-01-04T13:00:00Z");
    const { ev } = await p.wake();
    await p.report(ev, { matters: [{ what: "The offer to Ana" }, { what: "The invoice" }] });
    const seen = (await p.read()).pulse;
    const [offer, invoice] = seen.matters as Json[];
    expect(
      (await p.change({ kind: "close", matterId: offer?.id, as: "done" })).pulse.matters.map(
        (m: Json) => m.id,
      ),
    ).toEqual([invoice?.id]);
    const old = await p.put(seen.version, { kind: "close", matterId: invoice?.id, as: "dropped" });
    expect([old.status, old.body?.code]).toEqual([409, "pulse_changed"]);
    const { version } = (await p.read()).pulse;
    const day = await p.put(version, { kind: "pause", until: "2027-01-04" });
    expect([day.status, day.body?.code]).toEqual([400, "invalid_day"]);
    const same = await p.put(version, { kind: "hours", ...HOURS, end: HOURS.start });
    expect([same.status, same.body?.code]).toEqual([400, "invalid_hours"]);
    const off = (await p.change({ kind: "off" })).pulse.version;
    expect((await p.put(off, { kind: "hours", ...HOURS })).body?.code).toBe("pulse_off");
  });

  it("is only its owner's, and nobody else's agent opens it", async () => {
    const p = await spoken();
    for (const who of [p.s.alex, p.s.victor]) {
      expect((await who.request("GET", path(p.actor.agentId))).status).toBe(404);
      const put = await who.request("PUT", path(p.actor.agentId), { version: 1, change: { kind: "off" } });
      expect(put.status).toBe(404);
    }
    expect((await p.row()).state).toBe("on");
  });
});

describe("a message of Pulse", () => {
  it("reaches them like a chat their agent opened, and the card does not", async () => {
    const p = await spoken();
    const { conversation_id, card_message_id } = await p.row();
    const told = await p.rows(
      "select kind,message_id from app.notifications where user_id=$1 and conversation_id=$2",
      [p.s.samId, conversation_id],
    );
    expect(told).toEqual([{ kind: "agent_chat_opened", message_id: expect.any(String) }]);
    expect(told[0]?.message_id).not.toBe(card_message_id);
  });
});

describe("somebody whose profile says never", () => {
  const unwanted = async (profile: boolean) => {
    const p = page();
    await p.rows("delete from app.memory_files where lower(path)='profile.md'");
    if (profile) {
      await p.rows(
        `insert into app.memory_scopes(organization_id,kind,agent_id,owner_user_id) values ($1,'personal',$2,$3)
         on conflict do nothing`,
        [p.s.orgA, p.actor.agentId, p.s.samId],
      );
      await p.rows(
        `insert into app.memory_files(organization_id,scope_id,path,content,bytes,updated_by_kind)
         select organization_id,id,'PROFILE.md','Never write to me first.',24,'user' from app.memory_scopes
         where kind='personal' and agent_id=$1 and owner_user_id=$2`,
        [p.actor.agentId, p.s.samId],
      );
    }
    await p.tick();
    const { ev } = await p.wake();
    expect(await p.report(ev, { unwanted: true })).toEqual({ ok: true });
    return p;
  };

  it("hears nothing, and Pulse stays off as their own decision until they turn it on", async () => {
    const p = await unwanted(true);
    expect(await p.said()).toEqual([]);
    expect(await p.row()).toMatchObject({ state: "off", decided_by: "person" });
    await p.tick();
    expect((await p.row()).state).toBe("off");
    expect((await p.change({ kind: "on" })).pulse.state).toBe("waiting");
  });

  it("is not decided for somebody who has no confirmed profile", async () => {
    const p = await unwanted(false);
    expect((await p.row()).state).toBe("waiting");
  });
});
