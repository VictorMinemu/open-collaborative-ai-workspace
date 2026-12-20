import { expect } from "vitest";
import { TestClient } from "../../api/src/testing";
import { createIdentity, type Transport } from "./identity";
import { startMobile } from "./startup";

// Only the socket destination changes for the process-local test server. Keep
// the real application Origin, authentication routes and cookie checks intact.
export const origin = "https://127.0.0.1:6978";
export function testPhone(baseUrl: string) {
  const client = new TestClient(baseUrl);
  const transport: Transport = {
    async exchange({ method, url, headers, body, cookies }) {
      const endpoint = new URL(url);
      expect(endpoint.origin).toBe(origin);
      expect(headers.origin).toBe(origin);
      const res = await client.request(method, endpoint.pathname + endpoint.search, body, {
        headers,
        noCookies: !cookies,
      });
      return { status: res.status, body: res.body, url };
    },
    discard() {
      client.cookies.clear();
    },
  };
  const initial = startMobile("ios", "sandbox", origin, "dev.ocw.mobile.synthetic");
  if (initial.screen !== "signed-out") throw Error("Fixture origin unavailable");
  return createIdentity(initial.workspace, transport);
}
