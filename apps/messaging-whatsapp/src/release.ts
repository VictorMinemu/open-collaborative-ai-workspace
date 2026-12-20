import { createRequire } from "node:module";
import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
  UserFacingSocketConfig,
} from "@whiskeysockets/baileys";
import { z } from "zod";
import type { AuthState, Candidate } from "./socket";

type Library = typeof import("@whiskeysockets/baileys");
const pin = z.object({ name: z.literal("@whiskeysockets/baileys"), version: z.literal("7.1.0") });
const binary = z.instanceof(Uint8Array);
const pair = z.object({ public: binary, private: binary });
const credentials = z.object({
  signedIdentityKey: pair,
  signedPreKey: z.object({ keyPair: pair, signature: binary, keyId: z.int() }),
  registrationId: z.int(),
  noiseKey: pair,
  pairingEphemeralKeyPair: pair,
  advSecretKey: z.string().min(1),
  processedHistoryMessages: z.array(z.object({})),
  firstUnuploadedPreKeyId: z.int(),
  nextPreKeyId: z.int(),
  accountSyncCounter: z.int(),
  accountSettings: z.object({ unarchiveChats: z.boolean() }),
  registered: z.boolean(),
  me: z.object({ id: z.string(), lid: z.string().optional() }).optional(),
});
const records = {
  "pre-key": pair,
  session: binary,
  "sender-key": binary,
  "sender-key-memory": z.record(z.string(), z.boolean()),
  "app-state-sync-key": z.object({}),
  "app-state-sync-version": z.object({
    version: z.int(),
    hash: binary,
    indexValueMap: z.record(z.string(), z.object({ valueMac: binary })),
  }),
  "lid-mapping": z.string(),
  "device-list": z.array(z.string()),
  tctoken: z.object({ token: binary }),
  "identity-key": binary,
} satisfies Record<keyof SignalDataTypeMap, z.ZodType>;
function authState({ creds, keys }: AuthState): AuthenticationState {
  if (!credentials.safeParse(creds).success) throw new Error("Protocol state unavailable");
  return {
    // Keep the original mutable object. The provider updates it by reference
    // and some restored key records contain live protobuf instances.
    creds: creds as AuthenticationCreds,
    keys: {
      async get<T extends keyof SignalDataTypeMap>(kind: T, ids: string[]) {
        const stored = await keys.get(kind, ids);
        for (const value of Object.values(stored)) {
          if (!records[kind].safeParse(value).success) throw new Error("Protocol state unavailable");
        }
        return stored as Record<string, SignalDataTypeMap[T]>;
      },
      set: (data) => keys.set(data),
    },
  };
}

// The only runtime import is in this unprivileged process. A wrong, absent,
// incomplete or unloadable installation must keep the account unavailable.
export async function installedCandidate(
  info: () => unknown = () => createRequire(import.meta.url)("@whiskeysockets/baileys/package.json"),
  load: () => Promise<Library> = () => import("@whiskeysockets/baileys"),
): Promise<Candidate | null> {
  try {
    if (!pin.safeParse(info()).success) return null;
    const sdk = await load();
    if (
      [
        sdk.makeWASocket,
        sdk.initAuthCreds,
        sdk.BufferJSON.replacer,
        sdk.BufferJSON.reviver,
        sdk.proto.Message.AppStateSyncKeyData.fromObject,
      ].some((fn) => typeof fn !== "function")
    )
      return null;
    return {
      BufferJSON: sdk.BufferJSON,
      proto: sdk.proto,
      initAuthCreds: sdk.initAuthCreds,
      makeWASocket(options) {
        const config = { ...options, auth: authState(options.auth) } satisfies UserFacingSocketConfig;
        return sdk.makeWASocket(config);
      },
    };
  } catch {
    return null;
  }
}
