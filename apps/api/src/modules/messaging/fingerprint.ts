import type { Tx } from "@ocw/db";
import { withSavepoint } from "@ocw/db";
import type { Core } from "../../core";
import { changeLink } from "./accounts";
import { opaque } from "./credentials";
import type { Link } from "./leases";

// A server-keyed claim spans tenants, unlike contact and replay handles. Let the unique index
// arbitrate because an app-role SELECT must never see another tenant's claim.
export async function bindIdentity(tx: Tx, core: Core, l: Link, identity: string) {
  if (!/^\d{4,18}$/.test(identity)) return false;
  const fingerprint = opaque(core, "identity", l.provider, identity);
  if (l.fingerprint && l.fingerprint !== fingerprint) return false;
  try {
    return await withSavepoint(
      tx,
      async (sp) => {
        await changeLink(sp, l, {
          fingerprint,
          masked: `•••• ${identity.slice(-3)}`,
          claimed: true,
          verifiedAt: new Date().toISOString(),
        });
        return true;
      },
      Boolean,
    );
  } catch (error) {
    const err = error as { code?: string; cause?: { code?: string } };
    if ((err.cause?.code ?? err.code) === "23505") return false;
    throw error;
  }
}
