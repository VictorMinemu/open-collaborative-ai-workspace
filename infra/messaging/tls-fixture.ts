// Synthetic certificate generated in memory. All connects are translated to loopback by the test.
import { execFileSync } from "node:child_process";
import type { AddressInfo, Server } from "node:net";

export async function listenLocal(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}
export function ephemeralCertificate() {
  const pem = execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-nodes",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-subj",
      "/CN=web.whatsapp.com",
      "-addext",
      "subjectAltName=DNS:web.whatsapp.com,DNS:mmg.whatsapp.net",
      "-days",
      "1",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const idx = pem.indexOf("-----BEGIN CERTIFICATE-----");
  if (idx < 1) throw new Error("No TLS fixture");
  return { key: pem.slice(0, idx), cert: pem.slice(idx) };
}
