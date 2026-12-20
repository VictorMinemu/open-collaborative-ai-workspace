import { createHmac, randomUUID } from "node:crypto";
import { messagingCredentials, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { decodeKey } from "../../config/env";
import type { Core } from "../../core";

export function opaque(core: Core, purpose: string, ...parts: (string | number)[]) {
  const key = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!key) throw new Error("No messaging seal");
  return createHmac("sha256", key)
    .update(JSON.stringify(["ocw.messaging.digest.v1", purpose, ...parts]))
    .digest("hex");
}
type Binding = {
  organizationId: string;
  linkId: string;
  provider: "whatsapp" | "telegram";
  generation: number;
  kind: string;
  handle: string;
};
const Envelope = z.strictObject({ binding: z.string(), value: z.string() });
function bind(tx: Tx, b: Binding) {
  if (tenantOf(tx).organizationId !== b.organizationId) throw new Error("Wrong messaging tenant");
  return JSON.stringify([
    "ocw.messaging.seal.v1",
    b.organizationId,
    b.provider,
    b.linkId,
    b.generation,
    b.kind,
    b.handle,
  ]);
}
export async function putRecord(tx: Tx, core: Core, b: Binding, value: string, id?: string) {
  const aad = bind(tx, b);
  const data = JSON.stringify({ binding: aad, value });
  if (id) {
    await core.secrets.replaceSealed(tx, id, data, aad);
    return id;
  }
  return core.secrets.putSealed(tx, {
    name: randomUUID(),
    kind: b.kind === "address" ? "messaging_address" : "messaging_credential",
    value: data,
    aad,
  });
}
export async function openRecord(tx: Tx, core: Core, b: Binding, id: string) {
  const aad = bind(tx, b);
  try {
    const result = Envelope.parse(JSON.parse(await core.secrets.revealSealed(tx, id, aad)));
    if (result.binding === aad) return result.value;
  } catch {
    /* Do not let a parser or provider exception escape the credential boundary. */
  }
  throw new Error("Messaging credential unavailable");
}
export async function clearCredentials(tx: Tx, core: Core, linkId: string) {
  const refs = await tx
    .delete(messagingCredentials)
    .where(eq(messagingCredentials.linkId, linkId))
    .returning({ id: messagingCredentials.secretId });
  for (const ref of refs) await core.secrets.remove(tx, ref.id);
}
