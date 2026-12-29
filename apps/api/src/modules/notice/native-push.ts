import { createPrivateKey, sign } from "node:crypto";
import {
  type NativeAvailability,
  NativeDeviceToken,
  type NativePlatform,
  nativeApplication,
} from "@ocw/contracts";
import { z } from "zod";
import type { NativeReference } from "../../config/native-push";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import {
  createEgress,
  type Egress,
  type EgressResolver,
  egressFor,
  type NativeProviderFixture,
  postApns,
  readCapped,
} from "../../lib/egress";
import type { SecretStore } from "../../lib/secret-store";
import type { NativeSend, NativeTarget } from "./native-delivery";

export interface PushConfiguration {
  env: {
    NODE_ENV: "development" | "test" | "production";
    OCW_TEST_ROUTES: "on" | "off";
    OCW_NATIVE_APNS?: NativeReference | undefined;
    OCW_NATIVE_FCM?: NativeReference | undefined;
  };
  secretStore: SecretStore;
}
const target = {
  appId: z.enum([nativeApplication.production, nativeApplication.sandbox]),
  environment: z.enum(["production", "sandbox"]),
  privateKey: z.string().min(1).max(8192),
};
const apns = z.strictObject({
  ...target,
  teamId: z.string().regex(/^[A-Z0-9]{10}$/u),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/u),
});
const fcm = z.strictObject({
  ...target,
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u),
  clientEmail: z
    .string()
    .max(200)
    .regex(/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/u),
});
const title = "Tandem",
  body = "Open the app to check your inbox.";
export function fixedPayload(platform: NativePlatform, token: string) {
  return platform === "ios"
    ? { aps: { alert: { title, body } } }
    : {
        message: {
          token,
          notification: { title, body },
          android: { ttl: "0s", notification: { channel_id: "ocw-inbox" } },
        },
      };
}
export function nativeOutcome(
  platform: NativePlatform,
  status: number,
  text: string,
): Awaited<ReturnType<NativeSend>> {
  if (status === 429 || status === 503) return "retry";
  if (platform === "ios" && status === 200) return "accepted";
  try {
    const json: unknown = JSON.parse(text);
    if (platform === "ios") {
      const parsed = z.object({ reason: z.string() }).safeParse(json);
      if (
        parsed.success &&
        ((status === 410 && parsed.data.reason === "Unregistered") ||
          (status === 400 && parsed.data.reason === "BadDeviceToken"))
      )
        return "gone";
    } else if (status === 200) {
      return z.object({ name: z.string().regex(/^projects\/[^/]+\/messages\/[^/]+$/u) }).safeParse(json)
        .success
        ? "accepted"
        : "unknown";
    } else if (status === 404) {
      const parsed = z
        .object({
          error: z.object({
            details: z.array(z.object({ "@type": z.string(), errorCode: z.string().optional() })),
          }),
        })
        .safeParse(json);
      if (
        parsed.success &&
        parsed.data.error.details.some(
          (d) =>
            d["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
            d.errorCode === "UNREGISTERED",
        )
      )
        return "gone";
    }
  } catch {
    // There is no definitive token rejection in an unrecognized response.
  }
  return status >= 200 && status < 300 ? "unknown" : "failed";
}
function signer(env: PushConfiguration["env"], store: SecretStore, platform: NativePlatform) {
  const ref = platform === "ios" ? env.OCW_NATIVE_APNS : env.OCW_NATIVE_FCM;
  if (!ref) return null;
  try {
    const raw = store.resolveSync(ref);
    if (Buffer.byteLength(raw) > 16384) return null;
    const data = (platform === "ios" ? apns : fcm).parse(JSON.parse(raw));
    if (nativeApplication[data.environment] !== data.appId) return null;
    if (data.environment === "sandbox" && (env.NODE_ENV !== "test" || env.OCW_TEST_ROUTES !== "on"))
      return null;
    if (data.environment === "production" && env.NODE_ENV !== "production") return null;
    const key = createPrivateKey(data.privateKey);
    if ("keyId" in data) {
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
        return null;
    } else if (
      key.asymmetricKeyType !== "rsa" ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      !data.clientEmail.endsWith("@" + data.projectId + ".iam.gserviceaccount.com")
    )
      return null;
    return { data, key };
  } catch {
    return null;
  }
}
export function nativeCapabilities(env: PushConfiguration["env"], store: SecretStore): NativeAvailability {
  return {
    ios: signer(env, store, "ios")?.data.environment ?? null,
    android: signer(env, store, "android")?.data.environment ?? null,
  };
}

type SenderConfig = PushConfiguration & { egress?: Egress & EgressResolver };
type Authorization = { key: string; token: string; until: number };
const authorization = new WeakMap<SecretStore, Map<NativePlatform, Authorization>>();
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const googleOrigin = "https://oauth2.googleapis.com/token";

function signed(
  data: z.infer<typeof apns> | z.infer<typeof fcm>,
  key: ReturnType<typeof createPrivateKey>,
  iat: number,
) {
  const [head, body] =
    "keyId" in data
      ? [
          { alg: "ES256", kid: data.keyId },
          { iss: data.teamId, iat },
        ]
      : [
          { alg: "RS256", typ: "JWT" },
          {
            iss: data.clientEmail,
            iat,
            exp: iat + 3600,
            aud: googleOrigin,
            scope: "https://www.googleapis.com/auth/firebase.messaging",
          },
        ];
  const input = encode(head) + "." + encode(body);
  const signature = sign("sha256", Buffer.from(input), {
    key,
    dsaEncoding: "keyId" in data ? "ieee-p1363" : "der",
  });
  return input + "." + signature.toString("base64url");
}
async function post(egress: Egress, url: string, body: string, token?: string, timeoutMs = 5000) {
  const res = await egress.fetch(
    url,
    {
      method: "POST",
      body,
      redirect: "error",
      credentials: "omit",
      headers: token
        ? { "content-type": "application/json", authorization: "Bearer " + token }
        : { "content-type": "application/x-www-form-urlencoded" },
    },
    { requireHttps: true, maxBytes: 8192, timeoutMs },
  );
  const { text, truncated } = await readCapped(res, 8192);
  if (truncated) throw new Error("Invalid provider response");
  return { status: res.status, text };
}

async function credential(
  source: SenderConfig,
  platform: NativePlatform,
  signing: NonNullable<ReturnType<typeof signer>>,
  egress: Egress,
  fixture?: NativeProviderFixture,
) {
  const now = Math.floor(Date.now() / 1000);
  const fingerprint = sha256Hex(JSON.stringify(signing.data));
  const cache = authorization.get(source.secretStore) ?? new Map<NativePlatform, Authorization>();
  authorization.set(source.secretStore, cache);
  const prior = cache.get(platform);
  if (prior && prior.key === fingerprint && prior.until > now) return prior.token;
  cache.delete(platform);
  const jwt = signed(signing.data, signing.key, now);
  if (platform === "ios") {
    cache.set(platform, { key: fingerprint, token: jwt, until: now + 45 * 60 });
    return jwt;
  }
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt,
  });
  const result = await post(
    egress,
    fixture ? "https://oauth.fixture.test:6974/token" : googleOrigin,
    form.toString(),
    undefined,
    fixture?.timeoutMs,
  );
  if (result.status !== 200) return null;
  const value = z
    .object({
      access_token: z.string().regex(/^[a-zA-Z0-9_~.+/=-]{1,4096}$/u),
      expires_in: z.number().int().positive().max(3600),
      token_type: z.literal("Bearer"),
    })
    .parse(JSON.parse(result.text));
  cache.set(platform, { key: fingerprint, token: value.access_token, until: now + value.expires_in - 120 });
  return value.access_token;
}

/** Production never accepts a caller-supplied origin. Only a test can add
 * its own ephemeral certificate for the three mapped local fixture names. */
export async function sendNativePush(
  source: SenderConfig,
  device: NativeTarget,
  fixture?: NativeProviderFixture,
): ReturnType<NativeSend> {
  const { env, secretStore } = source;
  const { platform, environment, appId } = device;
  if (
    fixture
      ? env.NODE_ENV !== "test" ||
        env.OCW_TEST_ROUTES !== "on" ||
        environment !== "sandbox" ||
        fixture.port !== 6974
      : env.NODE_ENV !== "production" || environment !== "production"
  )
    return "failed";
  const parsed = NativeDeviceToken.safeParse(device);
  if (!parsed.success) return "failed";
  const current = signer(env, secretStore, platform);
  if (!current || current.data.environment !== environment || current.data.appId !== appId) return "failed";
  const egress = fixture
    ? createEgress({
        platformHosts: [],
        testHosts: new Map(["apns", "oauth", "fcm"].map((id) => [id + ".fixture.test", "127.0.0.1"])),
        nativeFixtureCa: fixture.certificate,
      })
    : source.egress;
  if (!egress) return "failed";
  let requested = false;
  try {
    const access = await credential(source, platform, current, egress, fixture);
    if (!access) return "failed";
    const token = platform === "ios" ? parsed.data.token.toLowerCase() : parsed.data.token;
    const payload = JSON.stringify(fixedPayload(platform, token));
    if ("keyId" in current.data) {
      requested = true;
      const res = await postApns(
        egress,
        { token, topic: appId, authorization: access, body: payload },
        fixture,
      );
      return nativeOutcome("ios", res.status, res.text);
    }
    const origin = fixture ? "https://fcm.fixture.test:6974" : "https://fcm.googleapis.com";
    const path = "/v1/projects/" + current.data.projectId + "/messages:send";
    requested = true;
    const res = await post(egress, origin + path, payload, access, fixture?.timeoutMs);
    return nativeOutcome("android", res.status, res.text);
  } catch {
    // A timeout after dispatch cannot distinguish a lost receipt from a sent alert.
    return requested ? "unknown" : "failed";
  }
}
export function nativeTransport(
  core: Pick<Core, "env" | "secretStore">,
  fixture?: NativeProviderFixture,
): NativeSend {
  if (fixture && (core.env.NODE_ENV !== "test" || core.env.OCW_TEST_ROUTES !== "on"))
    throw new Error("Local notification fixtures require the disposable test profile");
  const config = { env: core.env, secretStore: core.secretStore, egress: egressFor(core.env) };
  return (device) => sendNativePush(config, device, fixture);
}
