import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { canonicalJson, privateSignInAction } from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { type LiveStack, startLiveStack } from "./modules/browser/live-testing";
import {
  browserPassword,
  eventually,
  heldFixture,
  privatePath,
  proceed,
  serviceAccountDigest,
} from "./modules/browser/private-testing";
import { type GreenMail, startGreenMail } from "./testing-mail";
import { confirmedVault, privateProof } from "./testing-vault";

const address = "person@signin.ocw.test";
const sender = "service@signin.ocw.test";
const keys = generateKeyPairSync("ed25519");
export const mailRoutes = {
  options: `${privatePath}/mailboxes`,
  reserve: `${privatePath}/mail`,
  verify: `${privatePath}/verify-mail`,
};
export function mailStack() {
  let l: LiveStack;
  let gm: GreenMail;
  beforeAll(async () => {
    gm = await startGreenMail({ users: [address, "other@signin.ocw.test"] });
    l = await startLiveStack({
      env: {
        OCW_EGRESS_TEST_HOSTS: "greenmail=127.0.0.1",
        OCW_SIGNIN_SERVICES: "local-fixture",
        OCW_SIGNIN_FIXTURE_ACCOUNT: serviceAccountDigest,
        OCW_SIGNIN_FIXTURE_MAIL_PORT: String(gm.imapPort),
        OCW_SIGNIN_FIXTURE_MAIL_KEY: keys.publicKey
          .export({ type: "spki", format: "der" })
          .toString("base64url"),
      },
    });
  });
  afterAll(async () => {
    await l?.stop();
    await gm?.stop();
  });
  return () => ({ l, gm, s: l.s });
}
export async function mailAccount(f: ReturnType<ReturnType<typeof mailStack>>, who = 0) {
  const { gm, s, l } = f,
    account = gm.users[who];
  if (!account) throw new Error("Missing fixture");
  const created = await confirmedVault(s.sam, browserPassword, "POST", "/api/v1/keychain", {
    scope: "personal",
    kind: "basic",
    name: "Orders inbox",
    allowedHosts: [`greenmail:${gm.imapPort}`],
    username: account.login,
    password: account.password,
    agentIds: [s.scoutId],
  });
  if (created.status !== 201) throw new Error(`Missing mail key (${created.status})`);
  const keyId = String(created.body?.id);
  const res = await s.sam.request("POST", "/api/v1/automations", {
    name: `Delivery ${randomUUID().slice(0, 6)}`,
    agentId: s.scoutId,
    instructions: "Review ordinary inbound requests.",
    trigger: {
      kind: "mail",
      mailbox: {
        vaultItemId: keyId,
        host: "greenmail",
        port: gm.imapPort,
        folder: "INBOX",
        pollIntervalMinutes: 5,
      },
    },
    target: { kind: "channel", conversationId: l.ops },
    inbound: { action: "post", askBot: false, config: {} },
  });
  if (res.status !== 201) throw new Error(`Missing delivery fixture (${res.status})`);
  const row = async () =>
    (await s.su.query("select id,uid_validity,last_uid from app.mailboxes where vault_item_id=$1", [keyId]))
      .rows[0];
  await eventually(async () => !!(await row())?.uid_validity);
  return { keyId, mailboxId: String((await row()).id), row };
}
export async function reserveMail(
  f: ReturnType<ReturnType<typeof mailStack>>,
  account: Awaited<ReturnType<typeof mailAccount>>,
) {
  const { l, s } = f;
  const held = await heldFixture(l);
  const { operation, socket } = held;
  try {
    expect((await proceed(l, operation)).body).toEqual({ status: "mail" });
    const r = await s.sam.request("POST", mailRoutes.options, operation);
    expect(r.status).toBe(200);
    const list = r.body?.items as { id: string; alias: string; binding: string }[];
    const choice = list.find((i) => i.id === account.mailboxId);
    if (!choice) throw new Error("Private mailbox missing");
    expect(JSON.stringify(r.body).includes(address)).toBe(false);
    const input = { operation, mailboxId: choice.id, binding: choice.binding };
    const opts = await privateProof(
      s.sam,
      browserPassword,
      await privateSignInAction(operation, "mail", choice.id, choice.binding),
    );
    const post = (as = s.sam) => as.request("POST", mailRoutes.reserve, input, opts);
    expect((await s.sam.request("POST", mailRoutes.reserve, input)).status).toBe(403);
    for (const other of [s.eve, s.alex]) expect((await post(other)).status).toBe(403);
    expect((await post()).body).toEqual({ status: "waiting_mail" });
    expect((await post()).status).toBe(409);
    const receipt = (
      await s.su.query("select correlation from app.signin_mail_receipts where generation=$1", [
        held.generation,
      ])
    ).rows[0];
    if (!receipt) throw new Error("Missing reservation");
    const verify = () => s.sam.request("POST", mailRoutes.verify, input);
    return { ...held, input, verify, correlation: String(receipt.correlation) };
  } catch (err) {
    socket.close();
    throw err;
  }
}
export function delivery(
  correlation: string,
  options: { at?: number; wrongSigner?: boolean; from?: string; to?: string; forward?: boolean } = {},
) {
  const id = randomUUID(),
    at = options.at ?? Date.now();
  const privateKey = options.wrongSigner ? generateKeyPairSync("ed25519").privateKey : keys.privateKey;
  const body = canonicalJson(["ocw.signin.mail.v1", sender, address, correlation, id, at]);
  return {
    from: options.from ?? sender,
    to: options.to ?? address,
    subject: "OCW sign-in event",
    text: "Synthetic confirmation event only.",
    headers: {
      "X-OCW-SignIn": correlation,
      "X-OCW-Delivery": id,
      "X-OCW-Issued": String(at),
      "X-OCW-Proof": sign(null, Buffer.from(body), privateKey).toString("base64url"),
      ...(options.forward ? { "Resent-From": "other@signin.ocw.test" } : {}),
    },
  };
}
