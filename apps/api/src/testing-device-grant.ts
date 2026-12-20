import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  DEVICE_CODE_GRANT_TYPE,
  DeviceGrantBinding,
  DeviceGrantStartResponse,
  DeviceGrantTokenResponse,
  type DeviceProof,
  type DeviceProofChallenge,
  deviceProofBytes,
  PairingRequestView,
} from "@ocw/contracts";
import { TestClient, type TestStack } from "./testing";

type Target = { intent: "upgrade" | "replace_lost_key"; deviceId: string };

/** Match the disposable MCP issuer's HTTPS ingress on its own local API listener. */
export function testDeviceIngress(stack: TestStack) {
  const { OCW_PUBLIC_API_URL: api, OCW_PUBLIC_WEB_URL: web, OCW_TRUST_PROXY: proxies } = stack.env;
  if (api !== "https://workspace.ocw.test" || web !== api) return;
  const address = stack.built.app.server.address();
  if (
    !address ||
    typeof address === "string" ||
    address.address !== "127.0.0.1" ||
    stack.baseUrl !== `http://127.0.0.1:${address.port}` ||
    !Array.isArray(proxies) ||
    proxies.length !== 1 ||
    proxies[0] !== "127.0.0.1/32"
  )
    throw new Error("Expected the disposable issuer API");
  return { "x-forwarded-proto": "https" } as const;
}

export async function approveTestDevice(
  owner: TestClient,
  userCode: string,
  name: string,
  headers?: ReturnType<typeof testDeviceIngress>,
) {
  const base = "/api/v1/devices/pairings";
  const seen = await owner.request("POST", `${base}/lookup`, { userCode }, { headers });
  const view = PairingRequestView.safeParse(seen.body);
  if (seen.status !== 200 || !view.success || !view.data.review) throw new Error("Test device review failed");
  const decision = await owner.request(
    "POST",
    `${base}/approve`,
    {
      userCode,
      name,
      review: view.data.review,
    },
    { headers },
  );
  if (decision.status !== 200) throw new Error("Test device approval failed");
  return { review: view.data.review, requestIp: view.data.requestIp };
}

/** Keep synthetic private material inside the fixture. The API sees a real approval
 * followed by a proof from the candidate using the public enrollment routes. */
export async function pairSignedDevice(
  stack: TestStack,
  owner: TestClient,
  target?: Target,
  {
    name,
    platform,
    requestedName,
    runtimeVersion,
    typedCode,
    beforeReview,
  }: {
    name: string;
    platform: "darwin" | "linux" | "win32";
    requestedName?: string;
    runtimeVersion?: string;
    typedCode?: string;
    beforeReview?: (userCode: string) => Promise<void>;
  } = {
    name: "Signed fixture",
    platform: "linux",
  },
) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  if (!x) throw new Error("Missing public test key");
  const keyId = createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex");
  const prove = (challenge: DeviceProofChallenge): DeviceProof => ({
    version: 1,
    algorithm: "Ed25519",
    signature: sign(null, deviceProofBytes(challenge), privateKey).toString("base64url"),
  });
  const clientId = "ocw-runtime";
  const base = "/api/v1/devices/pairings";
  const headers = testDeviceIngress(stack);
  async function form(suffix: string, body: Record<string, string>) {
    const res = await fetch(stack.baseUrl + base + suffix, {
      method: "POST",
      headers,
      body: new URLSearchParams(body),
    });
    if (res.status !== 200) throw new Error(`Test authorization ${suffix || "start"} failed (${res.status})`);
    if (res.headers.get("cache-control") !== "no-store" || res.headers.get("pragma") !== "no-cache")
      throw new Error("Test authorization response could be cached");
    return res.json();
  }
  const candidate = {
    client_id: clientId,
    public_key: x,
    name: requestedName ?? name,
    platform,
    ...(runtimeVersion ? { runtime_version: runtimeVersion } : {}),
    ...(target ? { intent: target.intent, device_id: target.deviceId } : { intent: "new" }),
  };
  async function typed(code: string) {
    const res = await new TestClient(stack.baseUrl).request("POST", "/api/v1/devices/enroll", {
      ...candidate,
      code,
    });
    if (
      res.status !== 200 ||
      res.headers.get("cache-control") !== "no-store" ||
      res.headers.get("pragma") !== "no-cache"
    )
      throw new Error(`Test typed review failed (${res.status})`);
    return res.body;
  }
  const start = DeviceGrantStartResponse.safeParse(
    typedCode === undefined ? await form("", candidate) : await typed(typedCode),
  );
  if (!start.success) throw new Error("Unexpected authorization response");
  const { user_code: userCode, device_code: deviceCode } = start.data;
  await beforeReview?.(userCode);
  const view = await approveTestDevice(owner, userCode, name, headers);
  // Only the synthetic request's first poll deadline moves. The approval and grant retain their real lifetimes.
  const hash = createHash("sha256").update(deviceCode).digest("hex");
  await stack.built.core.bus.pub.hSet(`ocw:pair:v1:poll:${hash}`, "next", String(Date.now() - 1));
  const grant = DeviceGrantTokenResponse.safeParse(
    await form("/token", {
      grant_type: DEVICE_CODE_GRANT_TYPE,
      client_id: clientId,
      device_code: deviceCode,
    }),
  );
  if (!grant.success) throw new Error("Unexpected test grant");
  const { challenge, access_token: bootstrap } = grant.data;
  const final = await new TestClient(stack.baseUrl).request(
    "POST",
    `${base}/complete`,
    {
      challengeId: challenge.challengeId,
      proof: prove(challenge),
    },
    { headers: { ...headers, authorization: `Bearer ${bootstrap}` } },
  );
  const bound = DeviceGrantBinding.safeParse(final.body);
  if (
    final.status !== 200 ||
    final.headers.get("cache-control") !== "no-store" ||
    final.headers.get("pragma") !== "no-cache" ||
    !bound.success ||
    bound.data.deviceId !== grant.data.device_id ||
    challenge.fingerprint !== keyId
  )
    throw new Error("Test activation failed");
  const { deviceId, organizationId, generation } = bound.data;
  return {
    claims: { deviceId, organizationId, keyId, generation },
    reviewed: {
      machine: view.review.machine,
      address: view.requestIp,
      origin: new URL(start.data.verification_uri).origin,
      fingerprint: view.review.fingerprint,
      owner: view.review.ownerUserId,
    },
    containsPairingCode: (text: string) =>
      text.includes(deviceCode) || text.includes(userCode) || text.includes(userCode.replace("-", "")),
    ownerUserId: challenge.ownerUserId,
    clientId,
    publicKey: x,
    bootstrap,
    prove,
  };
}
// Only immediate pairing callers inspect the review. Long-lived and rotated fixtures do not carry it.
export type SignedTestDevice = Omit<
  Awaited<ReturnType<typeof pairSignedDevice>>,
  "reviewed" | "containsPairingCode"
>;
