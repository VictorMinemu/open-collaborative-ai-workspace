import { createHash, randomUUID } from "node:crypto";
import { canonicalJson, type PrivateSignInCommand, privateSignInAction } from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { aliasInput, profilePath, saveProfile, testOrigin } from "../../testing-profiles";
import { ok } from "../../testing-sandbox";
import { privateProof } from "../../testing-vault";
import { type LiveStack, liveSocket, startLiveStack, waitFor } from "./live-testing";

export const privatePath = `${profilePath}/operations`;
export const browserPassword = "another-long-password";
const sample = { username: "person@signin.ocw.test", password: randomUUID() };
export const approvedAccount = () => ({ ...aliasInput(), ...sample });
const group = { username: "group@signin.ocw.test", password: randomUUID() };
export const approvedShared = () => ({ ...aliasInput(), ...group });
const sharedDigest = createHash("sha256")
  .update(canonicalJson([group.username, group.password]))
  .digest("hex");
export const serviceAccountDigest = createHash("sha256")
  .update(canonicalJson([sample.username, sample.password]))
  .digest("hex");
export function privateStack(env: Record<string, string> = {}) {
  let live: LiveStack;
  beforeAll(async () => {
    live = await startLiveStack({
      env: {
        OCW_SIGNIN_SERVICES: "local-fixture",
        OCW_SIGNIN_FIXTURE_ACCOUNT: serviceAccountDigest,
        OCW_SIGNIN_FIXTURE_SHARED_ACCOUNT: sharedDigest,
        ...env,
      },
    });
  });
  afterAll(async () => live?.stop());
  return () => live;
}

export async function askPrivate(l: LiveStack, origin = testOrigin) {
  const { s } = l;
  const ev = await s.turnOf(s.sam, s.samDm);
  const contextId = await l.open(ev, `${origin}/login`);
  await ok(l.browser("signin", ev, { reason: "Sign in to the synthetic test application" }));
  const [req] = (
    await s.su.query<{ id: string; card_message_id: string }>(
      "select id,card_message_id from app.browser_signin_requests where context_id=$1",
      [contextId],
    )
  ).rows;
  if (!req) throw new Error("Missing sign-in request");
  return { contextId, messageId: req.card_message_id, requestId: req.id, ev };
}
export async function takePrivate(l: LiveStack, contextId: string) {
  const socket = await liveSocket(l.s.stack.baseUrl, await l.s.sam.token(), contextId, { countOnly: true });
  try {
    socket.send({ type: "take", privateVersion: 1 });
    const lease = await waitFor(() => socket.json.find((r) => r.type === "lease"));
    if (typeof lease.privateId !== "string") throw new Error("The server did not bind this tab");
    return { socket, leaseId: lease.privateId as string };
  } catch (e) {
    socket.close();
    throw e;
  }
}
export async function heldFixture(l: LiveStack, profileId?: string) {
  const id = profileId ?? (await saveProfile(l.s.sam, approvedAccount(), browserPassword));
  const ask = await askPrivate(l);
  const { socket, leaseId } = await takePrivate(l, ask.contextId);
  const link = { messageId: ask.messageId, contextId: ask.contextId, leaseId };
  const input = { ...link, profileId: id, expectedRevision: 1 };
  try {
    const response = await l.s.sam.request("POST", `${privatePath}/hold`, input);
    expect(response.status).toBe(200);
    const generation = response.body?.generation;
    if (typeof generation !== "string") throw new Error("Missing generation");
    return { ask, link, input, socket, generation, operation: { ...input, generation } };
  } catch (e) {
    socket.close();
    throw e;
  }
}
export async function eventually(predicate: () => Promise<boolean>) {
  await expect.poll(predicate, { timeout: 6000, interval: 40 }).toBe(true);
}
export const unknownLink = () => ({
  contextId: randomUUID(),
  messageId: randomUUID(),
  leaseId: randomUUID(),
});

export async function operationProof(
  l: LiveStack,
  operation: PrivateSignInCommand,
  intent: "use" | "factor" | "mail" = "use",
  mailboxId?: string,
) {
  return privateProof(l.s.sam, browserPassword, await privateSignInAction(operation, intent, mailboxId));
}
export async function proceed(l: LiveStack, operation: PrivateSignInCommand) {
  return l.s.sam.request("POST", `${privatePath}/continue`, operation, await operationProof(l, operation));
}
