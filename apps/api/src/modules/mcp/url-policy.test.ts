import { describe, expect, it } from "vitest";
import { checkMcpUrl, isMemberProposableUrl } from "./url-policy";

const ok = (url: string) => expect(checkMcpUrl(url), url).toEqual({ ok: true });
const refused = (url: string) => {
  const r = checkMcpUrl(url);
  expect(r.ok, url).toBe(false);
  if (!r.ok) expect(r.reason.length, url).toBeGreaterThan(0);
};

describe("checkMcpUrl (T-03.1-09-02)", () => {
  it("accepts https anywhere public or private", () => {
    ok("https://mcp.example.com/mcp");
    ok("https://mcp.example.com:8443/v1/mcp?x=1");
    ok("https://10.0.0.5/mcp");
    ok("https://[2001:db8::1]/mcp");
  });

  it("accepts http only to single-label compose hosts and RFC 1918 IPv4 literals", () => {
    ok("http://mcp-docs:8080/mcp");
    ok("http://fake-model:18999/mcp");
    ok("http://10.1.2.3/mcp");
    ok("http://172.16.0.9:3000/sse");
    ok("http://172.31.255.1/mcp");
    ok("http://192.168.1.20/mcp");
  });

  it("refuses http to public hosts", () => {
    refused("http://example.com");
    refused("http://mcp.example.com/mcp");
    refused("http://8.8.8.8/mcp");
    refused("http://172.32.0.1/mcp");
    refused("http://[fd00::1]/mcp");
  });

  it("refuses loopback, unspecified, link-local and metadata targets on any scheme", () => {
    for (const scheme of ["http", "https"]) {
      refused(`${scheme}://localhost/mcp`);
      refused(`${scheme}://LOCALHOST./mcp`);
      refused(`${scheme}://api.localhost/mcp`);
      refused(`${scheme}://127.0.0.1/mcp`);
      refused(`${scheme}://127.1.2.3/mcp`);
      refused(`${scheme}://2130706433/mcp`); // 127.0.0.1 in decimal
      refused(`${scheme}://0.0.0.0/mcp`);
      refused(`${scheme}://169.254.169.254/latest/meta-data`);
      refused(`${scheme}://169.254.1.1/mcp`);
      refused(`${scheme}://[::1]/mcp`);
      refused(`${scheme}://[::]/mcp`);
      refused(`${scheme}://[fe80::1]/mcp`);
      refused(`${scheme}://[::ffff:127.0.0.1]/mcp`);
      refused(`${scheme}://[fd00:ec2::254]/mcp`);
      refused(`${scheme}://metadata.google.internal/computeMetadata/v1`);
      refused(`${scheme}://metadata/computeMetadata/v1`);
    }
  });

  it("refuses other schemes, credentials in the URL and garbage", () => {
    refused("ftp://mcp.example.com/mcp");
    refused("file:///etc/passwd");
    refused("ws://mcp.example.com/mcp");
    refused("https://user:pass@mcp.example.com/mcp");
    refused("https://token@mcp.example.com/mcp");
    refused("not a url");
    refused("");
  });
});

describe("isMemberProposableUrl (07.26 D-51)", () => {
  type Opts = Parameters<typeof isMemberProposableUrl>[1];
  const member = (url: string, opts?: Opts) => isMemberProposableUrl(url, opts);
  const accepted = (url: string, opts?: Opts) => expect(member(url, opts), url).toEqual({ ok: true });
  const refusedMember = (url: string, opts?: Opts) => {
    const r = member(url, opts);
    expect(r.ok, url).toBe(false);
    if (!r.ok) expect(r.reason.length, url).toBeGreaterThan(0);
  };
  const testHosts = new Map([["fake-mcp", "127.0.0.1"]]);

  it("isMemberProposableUrl refuses http://10.0.0.5/mcp, http://mcp/mcp, https://169.254.169.254/, https://localhost/, https://user:pw@host/ and accepts https://mcp.holded.com/mcp; outside production a host in the test-host list passes", () => {
    for (const url of [
      "http://10.0.0.5/mcp",
      "http://mcp/mcp",
      "https://169.254.169.254/",
      "https://localhost/",
      "https://user:pw@host/",
      "https://user:pw@mcp.holded.com/mcp",
    ]) {
      refusedMember(url);
    }
    accepted("https://mcp.holded.com/mcp");
    accepted("https://api.githubcopilot.com/mcp/");
    accepted("https://MCP.Holded.com./mcp");
    accepted("https://h.example:8443/v1/mcp?x=1");
    accepted("https://8.8.8.8/mcp");
    accepted("https://[2606:4700::1111]/mcp");

    accepted("http://fake-mcp:4291/mcp", { production: false, testHosts });
    accepted("https://fake-mcp/mcp", { production: false, testHosts });
    refusedMember("http://fake-mcp:4291/mcp", { production: true, testHosts });
    refusedMember("http://fake-mcp:4291/mcp", { testHosts });
    refusedMember("http://fake-mcp:4291/mcp");
    refusedMember("http://other-mcp:4291/mcp", { production: false, testHosts });
  });

  it("refuses private, shared, unique-local, single-label and local-only hosts even over https", () => {
    for (const url of [
      "https://10.0.0.5/mcp",
      "https://172.16.0.9/mcp",
      "https://192.168.1.2/",
      "https://100.64.0.1/",
      "https://100.127.255.254/mcp",
      "https://[fd00::1]/",
      "https://[fc12:3456::1]/mcp",
      "https://mcp/mcp",
      "https://mcp-docs:8443/mcp",
      "https://mcp.corp.internal/mcp",
      "https://printer.local/",
      "https://nas.lan/mcp",
      "https://router.home.arpa/mcp",
      "https://PRINTER.LOCAL./",
      "http://mcp.example.com/mcp",
      "http://8.8.8.8/mcp",
      "ftp://mcp.example.com/mcp",
      "not a url",
      "",
    ]) {
      refusedMember(url);
    }
    // Neighbours of the refused ranges stay public.
    accepted("https://100.128.0.1/mcp");
    accepted("https://172.32.0.1/mcp");
    accepted("https://[fe00::1]/mcp");
    accepted("https://local.example.com/mcp");
    accepted("https://internal.example.com/mcp");
  });

  it("a test host never lifts the always-refused rules", () => {
    const hosts = new Map([
      ["localhost", "127.0.0.1"],
      ["metadata", "127.0.0.1"],
    ]);
    refusedMember("https://localhost/", { production: false, testHosts: hosts });
    refusedMember("http://metadata/computeMetadata/v1", { production: false, testHosts: hosts });
    refusedMember("https://user:pw@fake-mcp/mcp", { production: false, testHosts });
  });
});
