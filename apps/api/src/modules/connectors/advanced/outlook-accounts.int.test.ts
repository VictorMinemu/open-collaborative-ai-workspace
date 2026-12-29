import { CONNECTOR_DIRECTORY } from "@ocw/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Json, ok } from "../../../testing-connectors";
import { connectOutlook, type OutlookFixture, outlookTools, startOutlook } from "../../../testing-outlook";

/**
 * 2026-12-28 review, point 19: a person who connects a personal Outlook, and then several, keeps the tools of every
 * account that works, in the same chat. Real PostgreSQL and Redis; the provider is the in-process fake of
 * `infra/fake-model`.
 */

const STUDIO = "studio@outlook.test";
const PERSONAL = "personal@outlook.test";
const ALL = ["OUTLOOK_FETCH_EMAILS", "OUTLOOK_GET_PROFILE", "OUTLOOK_SEND_EMAIL"];

let o: OutlookFixture;
beforeEach(async () => {
  o = await startOutlook();
}, 60000);
afterEach(async () => {
  await o?.f.stop();
}, 60000);

const accounts = async () =>
  (
    await o.s.su.query(
      "select id, label, account_label, is_default, status from app.connector_accounts order by created_at",
    )
  ).rows;

it("keeps the first Outlook's tools when a second account's tools cannot be read", async () => {
  expect((await connectOutlook(o, o.ana, STUDIO)).state).toBe("done");
  expect(await outlookTools(o, o.ana)).toEqual(ALL);
  o.s.fakeComposio.control({ failingMailboxes: [PERSONAL] });
  await connectOutlook(o, o.ana, PERSONAL, { account: "personal" });
  expect(await outlookTools(o, o.ana)).toEqual(ALL);
}, 60000);

it("names each account by its address, says it on the card and keeps the tools when one expires", async () => {
  expect(await connectOutlook(o, o.ana, STUDIO)).toMatchObject({ label: STUDIO, providerLabel: null });
  await connectOutlook(o, o.ana, PERSONAL, { account: "personal" });
  expect(await accounts()).toMatchObject([
    { label: STUDIO, account_label: STUDIO, is_default: true },
    { label: "personal", account_label: PERSONAL, is_default: false },
  ]);
  await o.s.su.query("update app.connector_accounts set status='needs_reconnect' where label='personal'");
  expect(await outlookTools(o, o.ana)).toEqual(ALL);
}, 60000);

it("signing in again to the same mailbox takes the place of the sign-in that stopped working", async () => {
  await connectOutlook(o, o.ana, STUDIO);
  const [old] = await accounts();
  await o.s.su.query("update app.connector_accounts set status='needs_reconnect'");
  await connectOutlook(o, o.ana, STUDIO);
  const now = await accounts();
  expect(now).toHaveLength(1);
  expect(now[0]).toMatchObject({ label: STUDIO, is_default: true, status: "connected" });
  expect(now[0].id).not.toBe(old.id);
  const audit = await o.s.su.query(
    "select metadata from app.audit_events where action='connector.account_disconnected' and resource_id=$1",
    [old.id],
  );
  expect(audit.rows).toMatchObject([{ metadata: { method: "provider", replacedBy: now[0].id } }]);
  expect(await outlookTools(o, o.ana)).toEqual(ALL);
}, 60000);

it("offers an account its owner connected for the whole company from this chat", async () => {
  const { s, ana } = o;
  await s.su.query("update app.org_members set role='admin' where user_id=$1", [ana.userId]);
  await s.su.query("update auth.member set role='admin' where user_id=$1", [ana.userId]);
  await connectOutlook(o, ana, STUDIO, { account: "Estudio", for: { kind: "company" } });
  expect(await accounts()).toMatchObject([{ label: "Estudio", account_label: null }]);
  expect(await outlookTools(o, ana)).toEqual(ALL);
}, 60000);

it("says before connecting that the company's Microsoft app takes work accounts only, and connects a personal one the other way", async () => {
  const { f, s, ana } = o;
  const company = await f.registerService("Microsoft 365");
  const entry = CONNECTOR_DIRECTORY.find((e) => e.id === "microsoft-365-mcp");
  const ask = async (account?: string) => {
    const ev = await f.turnOf(ana.who, ana.dm, ana.agentId, { text: "conecta mi Outlook" });
    const answer = await f.connect(ev, {
      service: "Outlook",
      for: { kind: "me" },
      language: "es",
      ...(account ? { account } : {}),
    });
    expect(answer.body).toMatchObject({ ok: true, card: "sign_in" });
    return (await f.requests()).at(-1) as Json;
  };
  const cardOf = async (request: Json) => (await ok(f.readCard(ana.who, request.card_message_id))).connect;
  // The way in is checked against the fake; only then does the server get Microsoft's address, so nothing goes out.
  const work = await ask();
  expect(work).toMatchObject({ server_id: company.id });
  await s.su.query("update app.mcp_servers set url=$2 where id=$1", [company.id, entry?.url]);
  expect(await cardOf(work)).toMatchObject({ workAccountsOnly: "other_way" });

  const personal = await ask("ana.ruiz@outlook.com");
  expect(personal).toMatchObject({ way_in: "advanced", label: "ana.ruiz@outlook.com" });
  expect(personal.server_id).not.toBe(company.id);
  expect(await cardOf(personal)).not.toHaveProperty("workAccountsOnly");
}, 60000);
