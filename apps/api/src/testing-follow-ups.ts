import { randomUUID } from "node:crypto";
import { type FollowUpSource, type FollowUpTerms, FollowUpView } from "@ocw/contracts";
import type { TestClient } from "./testing";
import type { useBackground } from "./testing-background";
import { ok, type Res } from "./testing-sandbox";
import { confirmedVault } from "./testing-vault";

export function followTerms(source: FollowUpSource = { kind: "date", date: "2027-06-12" }): FollowUpTerms {
  return {
    objective: "Review the delivery deadline",
    source,
    timeZone: "Europe/Madrid",
    reviewDays: 2,
    reminderDays: 7,
    criteria: [{ id: randomUUID(), label: "Owner checked the latest facts", test: "review" }],
    actions: ["read", "compare", "record", "remind"],
    requiresApproval: ["close", "external_action"],
    assessment: "deterministic",
  };
}
export function followClient(who: TestClient, agentId: string) {
  const path = `/api/v1/background/${agentId}/follow-ups`;
  const item = (id: string) => `/api/v1/follow-ups/${id}`;
  const view = async (r: Promise<Res>, code = 200) => FollowUpView.parse(await ok(r, code));
  const create = (terms: FollowUpTerms) =>
    view(who.request("POST", path, { requestId: randomUUID(), terms }) as Promise<Res>, 201);
  const detail = (id: string) => view(who.request("GET", item(id)) as Promise<Res>);
  const decide = (d: FollowUpView, action: string, extra: Record<string, unknown> = {}) =>
    who.request("POST", `${item(d.id)}/decisions`, {
      requestId: randomUUID(),
      action,
      expectedVersion: d.version,
      ...(action === "confirm" ? { actionHash: d.actionHash } : {}),
      ...extra,
    }) as Promise<Res>;
  const apply = (d: FollowUpView, action: string, extra: Record<string, unknown> = {}) =>
    view(decide(d, action, extra));
  const edit = (d: FollowUpView, terms: FollowUpTerms) =>
    view(
      who.request("PATCH", item(d.id), {
        requestId: randomUUID(),
        terms,
        expectedVersion: d.version,
      }) as Promise<Res>,
    );
  return { path, item, create, detail, decide, apply, edit };
}

/** Only the local GreenMail account provisioned by the test harness. */
export async function registerFollowMailbox({
  s,
  core,
  mail,
  channelId,
}: ReturnType<ReturnType<typeof useBackground>["get"]>) {
  const user = mail?.users[0];
  if (!mail || !user) throw new Error("Missing local mailbox");
  const key = await ok(
    confirmedVault(s.victor, "correct-horse-battery", "POST", "/api/v1/keychain", {
      scope: "personal",
      kind: "basic",
      name: "Local mailbox",
      allowedHosts: [`greenmail:${mail.imapPort}`],
      username: user.login,
      password: user.password,
    }) as Promise<Res>,
    201,
  );
  const created = await ok(
    s.victor.request("POST", "/api/v1/automations", {
      name: "Supplier receipts",
      agentId: s.scoutId,
      instructions: "Review delivery dates.",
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
  const id = String(created.automation.id);
  const mailboxId = String(
    (await s.su.query("select id from app.mailboxes where automation_id=$1", [id])).rows[0].id,
  );
  const poll = async () => {
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      core.jobs.sendInTx(tx, "mailbox.poll", { organizationId: s.orgA, mailboxId }),
    );
    await core.jobs.drain("mailbox.poll");
  };
  await poll();
  return { id, mailboxId, poll, user, mail };
}
