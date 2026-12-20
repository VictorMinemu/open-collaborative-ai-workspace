import { createHash, createPublicKey, verify } from "node:crypto";
import { canonicalJson, type PrivateMailboxChoice, type PrivateMailIntent } from "@ocw/contracts";
import {
  type agentTurns,
  automations,
  mailboxes,
  signinMailReceipts as receipts,
  type signinPrivateHolds,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { conflict } from "../../lib/errors";
import { claimSignInKey, finishKeyUse, signInKeyAuthority } from "../keychain";
import type { PermissionService } from "../organization";
import { readSignInEnvelope, withMailbox } from "./imap";

const denied = () => conflict("This email check is no longer available.", "signin_mail_unavailable");
const recipient = "person@signin.ocw.test";
const sender = "service@signin.ocw.test";
const origin = "https://signin.ocw.test";
const FRESH_MS = 60_000;
type MailContext = {
  hold: typeof signinPrivateHolds.$inferSelect;
  service: { id: string; origin: string; revision: number };
  turn: typeof agentTurns.$inferSelect;
  now: number;
};
type Selection = Pick<PrivateMailIntent, "mailboxId" | "binding">;
function endpoint(core: Core, tx: Tx, f: MailContext) {
  const { env } = core;
  const { sessionId, userId, organizationId } = tenantOf(tx);
  const { hold, turn, service } = f;
  if (
    env.NODE_ENV !== "test" ||
    env.OCW_SIGNIN_SERVICES !== "local-fixture" ||
    !env.OCW_SIGNIN_FIXTURE_ACCOUNT ||
    service.id !== "ocw-signin-fixture" ||
    service.origin !== origin ||
    service.revision !== 1 ||
    !env.OCW_SIGNIN_FIXTURE_MAIL_KEY ||
    !env.OCW_SIGNIN_FIXTURE_MAIL_PORT ||
    env.OCW_EGRESS_TEST_HOSTS?.get("greenmail") !== "127.0.0.1" ||
    hold.userId !== userId ||
    hold.sessionId !== sessionId ||
    hold.organizationId !== organizationId ||
    turn.userId !== hold.userId ||
    turn.agentId !== hold.agentId ||
    turn.stoppedAt ||
    turn.organizationId !== organizationId ||
    hold.closedAt ||
    Date.parse(hold.expiresAt) <= Date.now() ||
    !["mail", "checking_mail"].includes(hold.state)
  )
    throw denied();
  return { host: "greenmail", port: env.OCW_SIGNIN_FIXTURE_MAIL_PORT, key: env.OCW_SIGNIN_FIXTURE_MAIL_KEY };
}

/** The reviewed local service issues signed delivery metadata. The verifier
 * never asks for a subject, body, attachment, code or sign-in URL. */
function authenticate(
  raw: Buffer,
  correlation: string,
  publicKey: string,
  created: number,
  deadline: number,
) {
  try {
    const fields = new Map<string, string>();
    const lines = raw
      .toString("ascii")
      .replace(/\r?\n[ \t]+/g, "")
      .split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const at = line.indexOf(":");
      if (at < 1) return null;
      const name = line.slice(0, at).toLowerCase(),
        value = line.slice(at + 1).trim();
      if (
        fields.has(name) ||
        !["from", "to", "x-ocw-signin", "x-ocw-delivery", "x-ocw-issued", "x-ocw-proof"].includes(name)
      )
        return null;
      fields.set(name, value);
    }
    const id = fields.get("x-ocw-delivery") ?? "",
      date = fields.get("x-ocw-issued") ?? "",
      proof = fields.get("x-ocw-proof") ?? "";
    const at = Number(date),
      now = Date.now();
    if (
      fields.get("from") !== sender ||
      fields.get("to") !== recipient ||
      fields.get("x-ocw-signin") !== correlation ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      !/^\d{13}$/.test(date) ||
      !/^[A-Za-z0-9_-]{86}$/.test(proof) ||
      at < created ||
      at > now ||
      now >= deadline ||
      now - at > FRESH_MS
    )
      return null;
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), type: "spki", format: "der" });
    const payload = Buffer.from(
      canonicalJson(["ocw.signin.mail.v1", sender, recipient, correlation, id, at]),
    );
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, payload, key, Buffer.from(proof, "base64url")))
      return null;
    return createHash("sha256").update(id).digest("hex");
  } catch {
    return null;
  } finally {
    raw.fill(0);
  }
}

export function createSignInMail(core: Core, perms: PermissionService) {
  async function sources(tx: Tx, f: MailContext, only?: Selection) {
    const { host, port, key } = endpoint(core, tx, f);
    const { hold } = f;
    const query = tx
      .select({ box: mailboxes })
      .from(mailboxes)
      .innerJoin(automations, eq(automations.id, mailboxes.automationId))
      .where(
        and(
          eq(mailboxes.ownerUserId, hold.userId),
          eq(mailboxes.status, "active"),
          eq(automations.status, "active"),
          eq(mailboxes.host, host),
          eq(mailboxes.port, port),
          eq(mailboxes.folder, "INBOX"),
          isNotNull(mailboxes.uidValidity),
          only ? eq(mailboxes.id, only.mailboxId) : undefined,
        ),
      )
      .orderBy(mailboxes.id)
      .limit(50);
    const rows = only ? await query.for("update", { of: mailboxes }) : await query;
    const out = [];
    for (const { box } of rows) {
      if (!box.vaultItemId || !box.uidValidity) continue;
      const input = {
        turn: f.turn,
        service: `${f.service.id}:${f.service.revision}:${key}`,
        origin,
        profileId: hold.profileId,
        profileRevision: hold.revision,
        generation: hold.generation,
        mailboxId: box.id,
        vaultItemId: box.vaultItemId,
        endpoint: `${host}:${port}`,
        validity: box.uidValidity,
        expiresAt: hold.expiresAt,
      };
      const live = await signInKeyAuthority(core, tx, perms, input);
      if (!live || (only && live.binding !== only.binding)) continue;
      out.push({
        input,
        box,
        choice: { id: box.id, alias: live.alias, binding: live.binding } satisfies PrivateMailboxChoice,
      });
    }
    return out;
  }
  async function selected(tx: Tx, f: MailContext, choice: Selection) {
    const [row] = await sources(tx, f, choice);
    if (!row) throw denied();
    return row;
  }
  async function receiptFor(tx: Tx, f: MailContext, choice: Selection) {
    const [receipt] = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.mailboxId, choice.mailboxId),
          eq(receipts.generation, f.hold.generation),
          eq(receipts.userId, f.hold.userId),
          eq(receipts.correlation, choice.binding),
          isNull(receipts.consumedAt),
          sql`${receipts.expiresAt}>clock_timestamp()`,
        ),
      )
      .for("update");
    if (!receipt) throw denied();
    return receipt;
  }
  return {
    async options(tx: Tx, f: MailContext) {
      if (f.hold.state !== "mail") throw denied();
      return { items: (await sources(tx, f)).map((s) => s.choice) };
    },
    async reserve(tx: Tx, f: MailContext, choice: Selection) {
      if (f.hold.state !== "mail") throw denied();
      const { box } = await selected(tx, f, choice);
      const { hold } = f;
      await tx.insert(receipts).values({
        organizationId: hold.organizationId,
        userId: hold.userId,
        mailboxId: box.id,
        generation: hold.generation,
        correlation: choice.binding,
        createdAt: new Date(f.now).toISOString(),
        expiresAt: new Date(Math.min(f.now + FRESH_MS, Date.parse(hold.expiresAt))).toISOString(),
      });
    },
    async claim(tx: Tx, f: MailContext, choice: Selection) {
      if (f.hold.state !== "checking_mail" || f.hold.mailAt) throw denied();
      const { host, port, key } = endpoint(core, tx, f);
      const { input } = await selected(tx, f, choice);
      const receipt = await receiptFor(tx, f, choice);
      const claim = await claimSignInKey(core, tx, perms, input, choice.binding);
      if (!claim || claim.creds.username !== recipient) throw denied();
      const { claimId, creds } = claim;
      const deadline = Date.parse(receipt.expiresAt);
      const read = async () => {
        if (Date.now() >= deadline) return null;
        try {
          return await withMailbox(
            egressFor(core.env),
            {
              host,
              port,
              folder: "INBOX",
              username: creds.username,
              password: creds.password,
              privateAllow: [],
            },
            async (client, box) => {
              const headers = await readSignInEnvelope(client, box, receipt.correlation, input.validity);
              return headers
                ? authenticate(headers, receipt.correlation, key, Date.parse(receipt.createdAt), deadline)
                : null;
            },
            undefined,
            { deadlineMs: Math.min(10000, Math.max(1, deadline - Date.now())) },
          );
        } catch {
          return null;
        }
      };
      return { claimId, read };
    },
    async complete(tx: Tx, f: MailContext, choice: Selection, claimId: string, value: string) {
      if (f.hold.state !== "checking_mail" || !f.hold.mailAt) throw denied();
      await selected(tx, f, choice);
      const receipt = await receiptFor(tx, f, choice);
      await tx
        .update(receipts)
        .set({ consumedAt: new Date(f.now).toISOString(), receipt: value })
        .where(eq(receipts.id, receipt.id));
      await finishKeyUse(tx, core, claimId, "consumed");
    },
    async failed(tx: Tx, claimId: string) {
      await finishKeyUse(tx, core, claimId, "failed");
    },
  };
}
export type SignInMail = ReturnType<typeof createSignInMail>;
