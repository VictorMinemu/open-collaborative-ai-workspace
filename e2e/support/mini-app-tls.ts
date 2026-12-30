import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, get } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const loopback = "127.0.0.1";
const apiPort = 6795;
const sites = ["workspace.test", "viewer.test", "forms.test"];
const origin = (name: string, port: number) => `https://${name}:${port}`;

function localUrl(input: string | undefined, kind: "postgres" | "redis") {
  const url = new URL(input ?? "");
  if (
    !["localhost", loopback].includes(url.hostname) ||
    !/^67\d\d$/.test(url.port) ||
    url.protocol !== kind + ":" ||
    url.pathname !== (kind === "redis" ? "/9" : "/ocw_e2e")
  )
    throw new Error("Requires the disposable mini app environment");
  return url.href;
}

/** Only the isolated database addresses are inherited. Test provider settings never reach production mode. */
export function productionProbeEnv(
  env: NodeJS.ProcessEnv,
  port: number,
  edgePort: number,
): NodeJS.ProcessEnv {
  return {
    HOST: loopback,
    PORT: String(port),
    NODE_ENV: "production",
    LOG_LEVEL: "silent",
    OCW_JOBS_WORKER: "off",
    DATABASE_URL: localUrl(env.DATABASE_URL, "postgres"),
    AUTH_DATABASE_URL: localUrl(env.AUTH_DATABASE_URL, "postgres"),
    REDIS_URL: localUrl(env.REDIS_URL, "redis"),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    OCW_SETUP_TOKEN: randomBytes(16).toString("hex"),
    OCW_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    OCW_PUBLIC_WEB_URL: origin("workspace.test", edgePort),
    OCW_PUBLIC_API_URL: origin("workspace.test", edgePort),
    OCW_APP_VIEWER_ORIGIN: origin("viewer.test", edgePort),
    OCW_APP_PUBLIC_ORIGIN: origin("forms.test", edgePort),
    OCW_TRUST_PROXY: loopback,
    OCW_MCP_REGISTRY_URL: "off",
    OCW_MODEL_CATALOG_URL: "off",
  };
}

function proofIdentity() {
  const cwd = mkdtempSync(join(tmpdir(), "mini-app-proof-"));
  try {
    const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd, stdio: "ignore" });
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-subj",
      "/CN=Mini App Test Root",
      "-days",
      "1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    );
    openssl(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "leaf.key",
      "-out",
      "leaf.csr",
      "-subj",
      "/CN=workspace.test",
    );
    writeFileSync(
      join(cwd, "leaf.ext"),
      "extendedKeyUsage=serverAuth\nsubjectAltName=" + sites.map((s) => "DNS:" + s).join(",") + "\n",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      "leaf.crt",
      "-days",
      "1",
      "-extfile",
      "leaf.ext",
    );
    const cert = readFileSync(join(cwd, "leaf.crt"));
    const ca = readFileSync(join(cwd, "ca.crt"));
    const leaf = new X509Certificate(cert);
    if (
      !leaf.verify(new X509Certificate(ca).publicKey) ||
      sites.some((site) => leaf.checkHost(site) !== site)
    )
      throw new Error("Unexpected local TLS identity");
    return {
      cert,
      ca,
      key: readFileSync(join(cwd, "leaf.key")),
      pin: createHash("sha256")
        .update(leaf.publicKey.export({ type: "spki", format: "der" }))
        .digest("base64"),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function miniAppTlsEdge() {
  const identity = proofIdentity();
  const viewerRequests: Array<{ cookie: boolean; authorization: boolean; referer: boolean }> = [];
  const server = createServer({ cert: identity.cert, key: identity.key }, (req, res) => {
    const host = req.headers.host;
    if (!sites.some((site) => host === site + ":" + port) || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    if (host === "workspace.test:" + port && req.url === "/check") {
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Set-Cookie": ["control=yes; Secure; SameSite=Strict", "broad=yes; Secure; Domain=test"],
      });
      res.end(
        `<!doctype html><iframe title="Viewer" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${viewer}/api/v1/mini-apps/viewer/abi-1"></iframe>`,
      );
      return;
    }
    if (req.url !== "/health" && req.url !== "/api/v1/mini-apps/viewer/abi-1") {
      res.writeHead(404).end();
      return;
    }
    if (req.url !== "/health" && host === "viewer.test:" + port)
      viewerRequests.push({
        cookie: !!req.headers.cookie,
        authorization: !!req.headers.authorization,
        referer: !!req.headers.referer,
      });
    const upstream = request(
      {
        host: loopback,
        port: apiPort,
        path: req.url,
        headers: {
          ...req.headers,
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
          "x-forwarded-for": loopback,
        },
      },
      (response) => {
        res.writeHead(response.statusCode ?? 500, response.headers);
        response.pipe(res);
      },
    );
    upstream.once("error", () => res.writeHead(503).end());
    upstream.end();
  });
  server.listen(0, loopback);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TLS address");
  const port = address.port;
  const viewer = origin("viewer.test", port);
  return {
    viewer,
    web: origin("workspace.test", port),
    port,
    viewerRequests,
    // Chromium trusts only this ephemeral verified leaf in its disposable process. No browser-wide trust override.
    chromiumArgs: [
      `--ignore-certificate-errors-spki-list=${identity.pin}`,
      `--host-resolver-rules=${sites.map((s) => "MAP " + s + " " + loopback).join(",")}, MAP * ~NOTFOUND`,
      "--no-proxy-server",
    ],
    get: (site: string, path: string, trust = true) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        get(
          {
            host: loopback,
            port,
            path,
            servername: site,
            headers: { host: site + ":" + port },
            ca: trust ? identity.ca : undefined,
            agent: false,
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        ).once("error", reject);
      }),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

export async function runProductionProbe(
  edge: Awaited<ReturnType<typeof miniAppTlsEdge>>,
  test: () => Promise<void>,
) {
  const env = productionProbeEnv(process.env, apiPort, edge.port);
  const api = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: resolve("apps/api"),
    env,
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 180; i++) {
      if (api.exitCode !== null) throw new Error("Production API failed startup");
      const response = await edge.get("workspace.test", "/health");
      if (response.status === 200 && JSON.parse(response.body).appViewerOrigin === edge.viewer) {
        await edge.get("viewer.test", "/health");
        await edge.get("forms.test", "/health");
        return await test();
      }
      await delay(250);
    }
    throw new Error("Production API not ready");
  } finally {
    if (api.exitCode === null && api.signalCode === null) {
      const closed = once(api, "close");
      api.kill("SIGTERM");
      const stop = setTimeout(() => api.kill("SIGKILL"), 12_000);
      await closed;
      clearTimeout(stop);
    }
  }
}
