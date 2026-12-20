import { Id } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { SecretsService } from "../secrets";
import { artifactKeyOrganization, type SessionArtifactKeys } from "./session-storage";

const refused = () => new Error("Protected session artifact unavailable");

/** The caller reauthorizes the publisher against the transfer before entering this transaction.
 * The device, recipient and maintenance callers never supply their own sealing identities. */
export function createSessionArtifactKeys(tx: Tx, secrets: SecretsService, actorId: string) {
  const ctx = tenantOf(tx);
  const owner = () => {
    if (!Id.safeParse(actorId).success || ctx.userId !== actorId) throw refused();
  };
  function binding(aad: string) {
    owner();
    if (artifactKeyOrganization(aad) !== ctx.organizationId) throw refused();
  }
  const keys = {
    async put(aad: string, key: Buffer) {
      try {
        binding(aad);
        if (!Buffer.isBuffer(key) || key.byteLength !== 32) throw refused();
        return await secrets.putSealed(tx, {
          name: "Session artifact",
          kind: "session_artifact_key",
          value: key.toString("base64"),
          aad,
        });
      } catch {
        throw refused();
      }
    },
    async get(aad: string, keyRef: string) {
      try {
        binding(aad);
        const sealed = await secrets.revealSealed(tx, Id.parse(keyRef), aad, "session_artifact_key");
        const key = Buffer.from(sealed, "base64");
        if (key.byteLength !== 32 || key.toString("base64") !== sealed) {
          key.fill(0);
          throw refused();
        }
        return key;
      } catch {
        throw refused();
      }
    },
    async remove(keyRef: string) {
      try {
        owner();
        await secrets.remove(tx, Id.parse(keyRef), "session_artifact_key");
      } catch {
        throw refused();
      }
    },
  } satisfies SessionArtifactKeys & { remove(keyRef: string): Promise<void> };
  return keys;
}
