import { HR_PERSONAL_DM_SENTENCE, HR_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { addMember } from "../../testing-hr";
import { DECEMBER, type HrAgentStack, type Json, NOVEMBER, startHrAgentStack } from "../../testing-hr-agent";

/**
 * 07.19-15 Task 2 (HRC-08; D-30, D-36, PD-17, Pitfalls 7-8; ADR-0054): who the HR agent may tell what. Personal HR data
 * is answered only in a 1:1 DM whose one human is the asker, and only about the asker's own person unless the asker is
 * an HR manager; a channel or a group DM (even of managers only) gets non-personal summaries or `personal_dm_only`; a
 * member asking about someone else gets `not_found`, never the row (the route runs as the member, under RLS, and the
 * HR lens is never set for them). Every name and amount is fictional.
 */

let s: HrAgentStack;
let noor: TestClient;
let channelId: string;
let managersGroupId: string;

const hrCall = (verb: string, event: Json, body: Json = {}) =>
  s.cell(`/hr/${verb}`, { eventId: event.eventId, agentId: event.agent.id, ...body });
const refused = (code: keyof typeof HR_TOOL_SENTENCES) => ({
  ok: false,
  code,
  sentence: HR_TOOL_SENTENCES[code],
});

const adaDm = async () => s.turnOf(s.admin, await s.dmWith(s.admin, s.agentId), s.agentId);
const maraDm = async () => s.turnOf(s.mara, await s.dmWith(s.mara, s.agentId), s.agentId);
const mention = () => `@${s.agentHandle} how are we doing?`;
const adaChannel = () => s.turnOf(s.admin, channelId, s.agentId, mention());
const maraChannel = () => s.turnOf(s.mara, channelId, s.agentId, mention());
const managersGroup = () => s.turnOf(s.admin, managersGroupId, s.agentId, mention());

const PEOPLE_NAMES = ["Mara Quill", "Xavi Stone", "Kai Brenner"];

beforeAll(async () => {
  s = await startHrAgentStack();
  const { client, userId: noorId } = await addMember(s.stack, s.admin, "Noor Vale", "admin");
  noor = client;
  const ch = await s.admin.request("POST", "/api/v1/channels", {
    name: "payroll-talk",
    visibility: "public",
  });
  expect(ch.status, JSON.stringify(ch.body)).toBe(200);
  channelId = (ch.body as Json).id as string;
  for (const member of [
    { kind: "agent", id: s.agentId },
    { kind: "user", id: s.maraId },
  ]) {
    const res = await s.admin.request("POST", `/api/v1/channels/${channelId}/members`, member);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const group = await s.admin.request("POST", "/api/v1/dms", {
    participants: [
      { kind: "user", id: noorId },
      { kind: "agent", id: s.agentId },
    ],
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  managersGroupId = (group.body as Json).id as string;
  expect(noor).toBeDefined();
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("a manager in their 1:1 DM with the HR agent", () => {
  it("ocw_hr_people lists names, groups and statuses (a query narrows them)", async () => {
    const event = await adaDm();
    const all = await hrCall("people", event);
    expect(all.body).toMatchObject({ ok: true, personal: true });
    expect(all.body!.text).toContain("3 people:");
    expect(all.body!.text).toContain("- Mara Quill · LatAm · active");
    expect(all.body!.text).toContain("- Xavi Stone · Spain · active");
    const one = await hrCall("people", event, { query: "xav" });
    expect(one.body!.text).toContain("1 person:");
    expect(one.body!.text).not.toContain("Mara Quill");
  });

  it("ocw_hr_person shows anyone's profile and current terms", async () => {
    const res = await hrCall("person", await adaDm(), { personId: s.people.kai });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    expect(res.body!.text).toContain("Kai Brenner (active, no workspace account)");
    expect(res.body!.text).toContain("Current terms: 950.00 USD a month from 1 Jan 2026.");
  });

  it("ocw_hr_month lists per-person lines with the engine's breakdowns and the route funding", async () => {
    const res = await hrCall("month", await adaDm(), { period: DECEMBER });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    const text = res.body!.text as string;
    expect(text).toContain("Pay run December 2026: waiting for confirmation. People: 3.");
    expect(text).toContain("- Mara Quill: 1,180.00 USD — Pay: 1,180.00 USD (1,180.00 USD monthly)");
    expect(text).toContain("- Xavi Stone: 1,400.00 EUR — Pay: 1,400.00 EUR (20 days × 70.00 EUR)");
    expect(text).toContain("Funding");
    expect(text).toContain("2,130.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00)");
  });

  it("ocw_hr_history lists a person's confirmed months and payouts", async () => {
    const res = await hrCall("history", await adaDm(), { personId: s.people.mara });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    expect(res.body!.text).toContain("November 2026: 1,180.00 USD");
    expect(res.body!.text).toContain("Payout: November 2026 · Provider · 1,180.00 USD · paid 28 Nov 2026");
  });
});

describe("a member in their 1:1 DM with the HR agent", () => {
  it("ocw_hr_person: their own person only; anyone else is not_found", async () => {
    const event = await maraDm();
    const own = await hrCall("person", event, { personId: s.people.mara });
    expect(own.body).toMatchObject({ ok: true, personal: true });
    expect(own.body!.text).toContain("Current terms: 1,180.00 USD a month from 1 Jan 2026.");
    for (const other of [s.people.xavi, s.people.kai]) {
      const res = await hrCall("person", event, { personId: other });
      expect(res.body).toEqual(refused("not_found"));
    }
  });

  it("ocw_hr_people is manager_only", async () => {
    const res = await hrCall("people", await maraDm());
    expect(res.body).toEqual(refused("manager_only"));
  });

  it("ocw_hr_month: the month's state for them and their own line only", async () => {
    const event = await maraDm();
    const december = await hrCall("month", event, { period: DECEMBER });
    expect(december.body).toMatchObject({ ok: true, personal: true });
    expect(december.body!.text).toContain("Your pay for December 2026 is not confirmed yet.");
    const november = await hrCall("month", event, { period: NOVEMBER });
    expect(november.body!.text).toContain("Your pay for November 2026 is confirmed: 1,180.00 USD.");
    for (const text of [december.body!.text, november.body!.text] as string[]) {
      expect(text).not.toContain("Xavi");
      expect(text).not.toContain("Kai");
    }
  });

  it("ocw_hr_history: their own by default; a crafted personId of someone else is not_found", async () => {
    const event = await maraDm();
    const own = await hrCall("history", event);
    expect(own.body).toMatchObject({ ok: true, personal: true });
    expect(own.body!.text).toContain("Pay history of Mara Quill");
    for (const verb of ["history", "calc", "simulate"]) {
      const res = await hrCall(verb, event, { personId: s.people.xavi });
      expect(res.body, verb).toEqual(refused("not_found"));
    }
  });

  it("their turn never reads another person's row: the transaction runs as them, without the HR lens", async () => {
    // A member's calc loads the month as they read it: only their own person is in it (RLS), so a crafted id finds
    // nothing, and their own result never carries anyone else's lines.
    const res = await hrCall("calc", await maraDm(), { personId: s.people.mara, period: DECEMBER });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    for (const name of PEOPLE_NAMES.slice(1)) expect(res.body!.text).not.toContain(name);
    expect(res.body!.text).not.toContain("1,400.00 EUR");
    expect(res.body!.text).not.toContain("950.00 USD");
  });
});

describe("outside a 1:1 DM (D-36): a channel or a group DM, even of managers only", () => {
  it("ocw_hr_person and ocw_hr_me are personal_dm_only for anyone", async () => {
    for (const event of [await adaChannel(), await managersGroup(), await maraChannel()]) {
      const person = await hrCall("person", event, { personId: s.people.mara });
      expect(person.body).toEqual(refused("personal_dm_only"));
      expect(person.body!.sentence).toBe(HR_PERSONAL_DM_SENTENCE);
      const me = await hrCall("me", event);
      expect(me.body).toEqual(refused("personal_dm_only"));
    }
  });

  it("ocw_hr_month: a manager gets the card's non-personal summary, never a name", async () => {
    for (const event of [await adaChannel(), await managersGroup()]) {
      const res = await hrCall("month", event, { period: DECEMBER });
      expect(res.body).toMatchObject({ ok: true, personal: false });
      const text = res.body!.text as string;
      expect(text).toContain("Pay run December 2026: waiting for confirmation.");
      expect(text).toContain("People: 3");
      for (const name of PEOPLE_NAMES) expect(text).not.toContain(name);
    }
  });

  it("code review WR-05: no summary lets one person's pay be derived outside a manager's 1:1 DM", async () => {
    // Managers only (Ada and Noor): a route of two shows its total, a route of one only its count.
    const group = (await hrCall("month", await managersGroup(), { period: DECEMBER })).body!.text as string;
    expect(group).toContain("Provider: 2,130.00 USD");
    expect(group).toContain("Spain direct: 1 person");
    expect(group).not.toContain("1,400.00 EUR");
    // A channel Mara reads (a payee of the Provider route): counts only, or she could subtract her own pay.
    const channel = (await hrCall("month", await adaChannel(), { period: DECEMBER })).body!.text as string;
    expect(channel).toContain("Provider: 2 people");
    expect(channel).toContain("Spain direct: 1 person");
    expect(channel).not.toContain("2,130.00 USD");
    expect(channel).not.toContain("1,400.00 EUR");
  });

  it("ocw_hr_people: a manager gets counts by group only, and a name query does not narrow them", async () => {
    const event = await adaChannel();
    const res = await hrCall("people", event, { query: "Mara" });
    expect(res.body).toMatchObject({ ok: true, personal: false });
    const text = res.body!.text as string;
    expect(text).toContain("3 people in HR.");
    expect(text).toContain("By group: LatAm 2 · Spain 1.");
    for (const name of PEOPLE_NAMES) expect(text).not.toContain(name);
  });

  it("a member in a channel: their month and history are personal_dm_only; people is manager_only", async () => {
    const event = await maraChannel();
    expect((await hrCall("month", event, { period: NOVEMBER })).body).toEqual(refused("personal_dm_only"));
    expect((await hrCall("history", event)).body).toEqual(refused("personal_dm_only"));
    expect((await hrCall("calc", event, { personId: s.people.mara })).body).toEqual(
      refused("personal_dm_only"),
    );
    expect((await hrCall("people", event)).body).toEqual(refused("manager_only"));
  });

  it("non-personal tools answer anywhere (a conversion in a channel)", async () => {
    const res = await hrCall("convert", await maraChannel(), { amount: "100.00", from: "USD", to: "EUR" });
    expect(res.body).toMatchObject({ ok: true, personal: false });
    expect(res.body!.text).toBe("100.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 92.00 EUR");
  });
});
