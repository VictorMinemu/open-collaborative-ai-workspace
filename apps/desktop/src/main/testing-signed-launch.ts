import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  type DesktopIdentity,
  desktopFingerprint,
  encodeDesktopKey,
} from "../../../local-runtime/src/desktop-identity.js";

/** Fresh disposable binding. Only the migration tests use the old pairing shape. */
export function signedLaunchFixture(apiUrl = "https://api.example.test") {
  const privateKey = encodeDesktopKey(generateKeyPairSync("ed25519").privateKey);
  return {
    kind: "signed",
    apiUrl,
    webUrl: "https://web.example.test",
    pairingId: randomBytes(32).toString("hex"),
    privateKey,
    recovery: {
      deviceId: randomUUID(),
      ownerUserId: randomUUID(),
      organizationId: randomUUID(),
      approvalId: randomUUID(),
      generation: 1,
      clientId: "ocw-desktop",
      fingerprint: desktopFingerprint(privateKey),
    },
  } satisfies DesktopIdentity;
}
