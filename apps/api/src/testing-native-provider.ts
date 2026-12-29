import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretStore } from "./lib/secret-store";

export function localCertificate(purpose: "provider" | "device" = "provider") {
  const cwd = mkdtempSync(join(tmpdir(), "ocw-native-provider-"));
  try {
    writeFileSync(
      join(cwd, "local.cnf"),
      [
        "[req]",
        "distinguished_name=dn",
        "x509_extensions=ext",
        "prompt=no",
        "[dn]",
        purpose === "device" ? "CN=127.0.0.1" : "CN=apns.fixture.test",
        "[ext]",
        "basicConstraints=critical,CA:TRUE",
        purpose === "device"
          ? "subjectAltName=IP:127.0.0.1"
          : "subjectAltName=DNS:apns.fixture.test,DNS:oauth.fixture.test,DNS:fcm.fixture.test",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "1",
        "-nodes",
        "-config",
        "local.cnf",
        "-keyout",
        "local.key",
        "-out",
        "local.crt",
      ],
      { cwd, stdio: "ignore" },
    );
    return { key: readFileSync(join(cwd, "local.key")), cert: readFileSync(join(cwd, "local.crt")) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
function signer(ios: boolean) {
  const pair = ios
    ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}
const app = { appId: "dev.ocw.mobile.synthetic", environment: "sandbox" } as const;
const apple = () => ({ ...app, privateKey: signer(true), teamId: "AAAAAAAAAA", keyId: "BBBBBBBBBB" });
const google = () => ({
  ...app,
  privateKey: signer(false),
  projectId: "synthetic-project",
  clientEmail: "sender@synthetic-project.iam.gserviceaccount.com",
});
function signed(input: string, privateKey: string, ios: boolean) {
  const [head, body, sig] = input.split(".");
  if (!head || !body || !sig) return false;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const algorithm = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    if (
      ios
        ? claims.iss !== "AAAAAAAAAA" || algorithm.kid !== "BBBBBBBBBB" || algorithm.alg !== "ES256"
        : claims.iss !== "sender@synthetic-project.iam.gserviceaccount.com" ||
          algorithm.alg !== "RS256" ||
          claims.aud !== "https://oauth2.googleapis.com/token" ||
          claims.scope !== "https://www.googleapis.com/auth/firebase.messaging"
    )
      return false;
    return verify(
      "sha256",
      Buffer.from(head + "." + body),
      { key: createPublicKey(privateKey), dsaEncoding: ios ? "ieee-p1363" : "der" },
      Buffer.from(sig, "base64url"),
    );
  } catch {
    return false;
  }
}

/** One loopback TLS listener implements three independent test names. No
 * request bodies, device tokens or signing keys are retained by the fake. */
export async function localNativeProvider(accepted?: (platform: "ios" | "android", token: string) => void) {
  const { key, cert } = localCertificate();
  let appleKey = apple(),
    googleKey = google();
  let result: "ok" | "gone" | "retry" | "timeout" | "redirect" | "unavailable" = "ok";
  const counts = { ios: 0, android: 0, oauth: 0, wrong: 0, malformed: 0 };
  const env = {
    NODE_ENV: "test" as const,
    OCW_TEST_ROUTES: "on" as const,
    OCW_NATIVE_APNS: { provider: "env" as const, key: "OCW_NATIVE_TEST_APNS" },
    OCW_NATIVE_FCM: { provider: "env" as const, key: "OCW_NATIVE_TEST_FCM" },
  };
  const secretStore: SecretStore = {
    resolveSync(ref) {
      if (ref.provider !== "env") throw new Error("Unconfigured");
      if (ref.key === "OCW_NATIVE_TEST_APNS") return JSON.stringify(appleKey);
      if (ref.key === "OCW_NATIVE_TEST_FCM") return JSON.stringify(googleKey);
      throw new Error("Unconfigured");
    },
  };
  const server = createSecureServer({ key, cert, allowHTTP1: true });
  const open = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  server.on("request", async (req, res) => {
    const host = (req.headers[":authority"] ?? req.headers.host)?.toString().split(":")[0];
    const fail = () => {
      counts.malformed++;
      res.writeHead(400);
      res.end();
    };
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(Buffer.from(chunk));
    const input = Buffer.concat(data).toString("utf8");
    const title = "Tandem",
      body = "Open the app to check your inbox.";
    const auth = String(req.headers.authorization ?? "");
    if (req.method !== "POST") return fail();
    if (host === "oauth.fixture.test" && req.url === "/token") {
      counts.oauth++;
      const values = new URLSearchParams(input);
      if (
        !signed(values.get("assertion") ?? "", googleKey.privateKey, false) ||
        values.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer"
      )
        return fail();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ access_token: "local-grant", expires_in: 3600, token_type: "Bearer" }));
    }
    let destination: string;
    if (host === "apns.fixture.test" && /^\/3\/device\/[0-9a-f]{64}$/u.test(req.url ?? "")) {
      destination = req.url!.slice("/3/device/".length);
      counts.ios++;
      if (
        req.httpVersionMajor !== 2 ||
        req.headers["apns-topic"] !== app.appId ||
        req.headers["apns-push-type"] !== "alert" ||
        !auth.startsWith("bearer ") ||
        !signed(auth.slice(7), appleKey.privateKey, true) ||
        input !== JSON.stringify({ aps: { alert: { title, body } } })
      )
        return fail();
    } else if (host === "fcm.fixture.test" && req.url === "/v1/projects/synthetic-project/messages:send") {
      counts.android++;
      const parsed = JSON.parse(input);
      if (
        auth !== "Bearer local-grant" ||
        typeof parsed.message?.token !== "string" ||
        input !==
          JSON.stringify({
            message: {
              token: parsed.message.token,
              notification: { title, body },
              android: { ttl: "0s", notification: { channel_id: "ocw-inbox" } },
            },
          })
      )
        return fail();
      destination = parsed.message.token;
    } else {
      counts.wrong++;
      return fail();
    }
    if (result === "timeout") return;
    if (result === "redirect") {
      res.writeHead(307, { location: "https://apns.fixture.test:6974/other" });
      return res.end();
    }
    if (result === "retry") {
      res.writeHead(429);
      return res.end();
    }
    if (result === "unavailable") {
      res.writeHead(503);
      return res.end();
    }
    const ios = host === "apns.fixture.test";
    if (result === "gone") {
      res.writeHead(ios ? 410 : 404, { "content-type": "application/json" });
      return res.end(
        JSON.stringify(
          ios
            ? { reason: "Unregistered" }
            : {
                error: {
                  details: [
                    {
                      "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                      errorCode: "UNREGISTERED",
                    },
                  ],
                },
              },
        ),
      );
    }
    // Compare only the current synthetic token, after all protocol checks.
    accepted?.(ios ? "ios" : "android", destination);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(ios ? "" : JSON.stringify({ name: "projects/synthetic-project/messages/123" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(6974, "127.0.0.1", resolve);
  });
  return {
    counts,
    env,
    secretStore,
    transport: { certificate: cert, port: 6974 as const, timeoutMs: 1300 },
    outcome(value: typeof result) {
      result = value;
    },
    rotate() {
      appleKey = apple();
      googleKey = google();
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of open) socket.destroy();
      }),
  };
}
