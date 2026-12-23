import { describe, expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { createEgress } from "../../lib/egress";
import { apiHostFindings, apiHostResolves } from "./api-host";

const env = loadEnv({
  DATABASE_URL: "postgres://app:x@db.internal:6543/ocw",
  AUTH_DATABASE_URL: "postgres://auth:x@db.internal:6543/ocw",
  REDIS_URL: "redis://cache.internal:6380",
  BETTER_AUTH_SECRET: "b".repeat(32),
  OCW_SETUP_TOKEN: "s".repeat(16),
  OCW_ENCRYPTION_KEY: "a".repeat(64),
  OCW_PUBLIC_API_URL: "https://ocw.example.com",
  NODE_ENV: "test",
  OCW_EGRESS_TEST_HOSTS: "fake-rest=127.0.0.1",
});
const codes = (url: string) => apiHostFindings(url, { env }).map((f) => f.code);
describe("API connector host", () => {
  it.each([
    ["http://api.example.com", "host_scheme"],
    ["https://1.2.3.4", "host_ip_literal"],
    ["https://[2606:4700::1]", "host_ip_literal"],
    ["https://api.example.com:8443", "host_port"],
    ["https://ocw.example.com", "host_platform"],
    ...[
      "localhost",
      "postgres",
      "api",
      "metadata.google.internal",
      "crm.local",
      "x.lan",
      "y.home.arpa",
      "z.corp",
    ].map((host) => ["https://" + host, "host_refused"] as const),
  ] as const)("refuses %s", (url, code) => expect(codes(url)).toContain(code));
  it("allows public names and subpaths", () => {
    expect(codes("https://api.example.com")).toEqual([]);
    expect(codes("https://api.example.com/v2")).toEqual([]);
  });
  it("admits a configured test host only outside production and never the platform", async () => {
    const url = "http://fake-rest:41234/rest";
    expect(codes(url)).toEqual([]);
    expect(
      await apiHostResolves(
        { env },
        "fake-rest",
        createEgress({ platformHosts: [], testHosts: env.OCW_EGRESS_TEST_HOSTS }),
      ),
    ).toBeNull();
    expect(apiHostFindings(url, { env: { ...env, NODE_ENV: "production" } }).map((f) => f.code)).toEqual(
      expect.arrayContaining(["host_scheme", "host_refused", "host_port"]),
    );
    const testHosts = new Map([
      ["api", "127.0.0.1"],
      ["ocw.example.com", "127.0.0.1"],
    ]);
    for (const host of testHosts.keys())
      expect(
        apiHostFindings("https://" + host, { env: { ...env, OCW_EGRESS_TEST_HOSTS: testHosts } }),
      ).toContainEqual({ code: "host_platform", severity: "block", count: 1 });
  });
  it("classifies every DNS answer and fails closed without a successful resolution", async () => {
    const resolve = (addresses: string[]) =>
      apiHostResolves(
        { env },
        "public.example.com",
        createEgress({
          platformHosts: [],
          lookup: async () => {
            if (!addresses.length) throw new Error("DNS failed");
            return addresses.map((address) => ({ address, family: 4 as const }));
          },
        }),
      );
    expect(await resolve(["8.8.8.8", "1.1.1.1"])).toBeNull();
    expect(await resolve(["8.8.8.8", "192.168.3.2"])).toBe("host_private_dns");
    expect(await resolve(["127.0.0.1", "8.8.8.8"])).toBe("host_private_dns");
    expect(await resolve([])).toBe("host_unresolved");
  });
});
