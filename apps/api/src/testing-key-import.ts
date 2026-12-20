import { randomUUID } from "node:crypto";
import { KEY_IMPORT_RECEIPT, KEY_IMPORT_SELECTION, KeyImportPreview, keyImportAction } from "@ocw/contracts";
import type { TestClient } from "./testing";
import { profilePassword } from "./testing-profiles";
import type { Fixture } from "./testing-tool-approvals";
import { privateProof } from "./testing-vault";
export const route = "/api/v1/keychain/import";
export const entry = (origin = "https://portal.example", name = randomUUID()) => ({
  name,
  type: 1,
  login: { username: randomUUID(), password: randomUUID(), uris: [{ uri: origin }] },
});
export const file = (...items: unknown[]) => Buffer.from(JSON.stringify({ encrypted: false, items }));
export async function upload(
  f: Fixture,
  client: TestClient,
  path: "preview" | "confirm",
  bytes: Uint8Array,
  headers: Record<string, string> = {},
  stream = false,
) {
  const body = stream
    ? new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes.subarray(0, 8));
          c.enqueue(bytes.subarray(8));
          c.close();
        },
      })
    : Buffer.from(bytes);
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      origin: f.stack.env.OCW_PUBLIC_WEB_URL,
      cookie: client.cookieHeader,
      "content-type": "application/octet-stream",
      ...headers,
    },
    body,
    duplex: "half",
  };
  const res = await fetch(`${f.stack.baseUrl}${route}/${path}`, init);
  const result = (await res.json()) as unknown;
  return { status: res.status, body: result, noStore: res.headers.get("cache-control") === "no-store" };
}
export async function preview(f: Fixture, bytes: Uint8Array) {
  const r = await upload(f, f.sam, "preview", bytes, {}, true);
  if (r.status !== 200 || !r.noStore) throw new Error(`Preview refused (${r.status})`);
  return KeyImportPreview.parse(r.body);
}
export const ids = (p: KeyImportPreview) => p.rows.flatMap((r) => ("id" in r ? [r.id] : []));
export async function selection(f: Fixture, p: KeyImportPreview, selected: string[]) {
  const proof = await privateProof(f.sam, profilePassword, await keyImportAction(p, selected));
  return { ...proof.headers, [KEY_IMPORT_RECEIPT]: p.receiptId, [KEY_IMPORT_SELECTION]: selected.join(",") };
}
