import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { confirmedVault } from "../../testing-vault";
import { followUpCard } from "../chat";
import { createPermissionService } from "../organization";
import { followUpFeed } from "./follow-up-source";
import { pollMailbox } from "./mailboxes";

const f = useBackground({ mail: true });
it("accepts only the current owner's verified endpoint and exact accepted events", async () => {
  const { s, feed, core } = f.get();
  const perms = createPermissionService(core);
  const as = { organizationId: s.orgA, userId: s.victorId };
  const lookup = (actor = as, eventId?: string) =>
    core.db.withTenant(actor, (tx) => followUpFeed(tx, perms, { kind: "webhook", id: feed.id }, eventId));
  expect(await lookup()).toMatchObject({ kind: "webhook", id: feed.id, event: null });
  expect(await lookup({ ...as, userId: s.samId })).toBeNull();
  expect(await lookup({ organizationId: s.orgB, userId: s.eveId })).toBeNull();
  await feed.send({ tamper: true });
  expect((await lookup())?.event).toBeNull();
  await feed.send();
  await core.jobs.drain("automation.inbound");
  const fact = await lookup();
  if (!fact?.event) throw new Error("No committed event");
  expect(JSON.stringify(fact)).not.toMatch(/Arrival|signature|externalId|token|body|sender|subject|http:/i);
  expect(await lookup(as, fact.event.id)).toEqual(fact);
  expect(await lookup(as, randomUUID())).toBeNull();
  await s.su.query("update app.webhook_endpoints set deleted_at=now() where automation_id=$1", [feed.id]);
  expect(await lookup(as, fact.event.id)).toBeNull();
});
it("requires a live board, readable channel and undeleted root", async () => {
  const { s, cardId, core, boardId } = f.get();
  const as = { organizationId: s.orgA, userId: s.samId };
  const read = (actor = as) => core.db.withTenant(actor, (tx) => followUpCard(tx, core, cardId));
  expect(await read()).toMatchObject({ id: cardId, conversationId: boardId, version: "1", done: false });
  expect(await read({ ...as, userId: s.alexId })).toBeNull();
  expect(await read({ organizationId: s.orgB, userId: s.eveId })).toBeNull();
  await ok(s.sam.request("DELETE", `/api/v1/messages/${cardId}`) as Promise<Res>);
  expect(await read()).toBeNull();
});
it("uses the mailbox's verified local IMAP cursor and refuses it after a credential failure", async () => {
  const { s, core, mail, channelId } = f.get();
  const u = mail?.users[0];
  if (!mail || !u) throw new Error("No disposable inbox");
  const perms = createPermissionService(core);
  const key = await ok(
    confirmedVault(s.victor, "correct-horse-battery", "POST", "/api/v1/keychain", {
      scope: "personal",
      kind: "basic",
      name: "Test mailbox",
      allowedHosts: [`greenmail:${mail.imapPort}`],
      username: u.login,
      password: u.password,
    }) as Promise<Res>,
    201,
  );
  const created = await ok(
    s.victor.request("POST", "/api/v1/automations", {
      name: "Supplier mail",
      agentId: s.scoutId,
      instructions: "Check delivery dates.",
      trigger: {
        kind: "mail",
        mailbox: {
          vaultItemId: key.id,
          host: "greenmail",
          port: mail.imapPort,
          folder: "INBOX",
          pollIntervalMinutes: 5,
        },
      },
      target: { kind: "channel", conversationId: channelId },
      inbound: { action: "post", askBot: true, config: {} },
    }) as Promise<Res>,
    201,
  );
  const id = created.automation.id as string;
  const [{ id: mailboxId }] = (await s.su.query("select id from app.mailboxes where automation_id=$1", [id]))
    .rows;
  const as = { organizationId: s.orgA, userId: s.victorId };
  const lookup = (actor = as) =>
    core.db.withTenant(actor, (tx) => followUpFeed(tx, perms, { kind: "mail", id }));
  const ingest = () => pollMailbox(core, perms, { organizationId: s.orgA, mailboxId });
  await ingest();
  expect(await lookup()).toMatchObject({ kind: "mail", id, event: null });
  await mail.sendMail({
    from: "local@sender.test",
    to: u.address,
    subject: "PRIVATE_SUBJECT",
    text: "PRIVATE_BODY",
  });
  await ingest();
  await core.jobs.drain("automation.inbound");
  const fact = await lookup();
  expect(fact?.event?.id).toBeTruthy();
  expect(JSON.stringify(fact)).not.toMatch(/PRIVATE|sender|password|INBOX|greenmail/);
  expect(await lookup({ organizationId: s.orgB, userId: s.eveId })).toBeNull();
  await s.su.query("update app.mailboxes set status='auth_failed' where id=$1", [mailboxId]);
  expect(await lookup()).toBeNull();
});
