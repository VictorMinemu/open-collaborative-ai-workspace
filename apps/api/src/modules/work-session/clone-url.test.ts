import { DEFAULT_CLONE_HOSTS } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type CloneLookup, validateCloneUrl } from "./clone-url";

/**
 * 07.22-12 (D-06, D-18, Pitfall 4; T-07.22-12-01): a Git URL to copy passes the shape check, the organization's allowed
 * sites (the shared egress rule in allowlist mode) and the shared address rule on EVERY resolved answer. The resolver is
 * injected: no test touches the network.
 */

const HOSTS = [...DEFAULT_CLONE_HOSTS];

/** A resolver answering `answers` for every name, recording what it was asked. */
function resolver(answers: string[] | Error): CloneLookup & { asked: string[] } {
  const asked: string[] = [];
  const lookup: CloneLookup = async (host) => {
    asked.push(host);
    if (answers instanceof Error) throw answers;
    return answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return Object.assign(lookup, { asked });
}

const PUBLIC = resolver(["140.82.112.3"]);

describe("validateCloneUrl", () => {
  it("accepts a public repository on an allowed site and returns its host, port and owner/repo", async () => {
    const lookup = resolver(["140.82.112.3"]);
    expect(await validateCloneUrl("https://github.com/acme/site", HOSTS, lookup)).toEqual({
      ok: true,
      host: "github.com",
      port: 443,
      ownerRepo: "acme/site",
    });
    expect(lookup.asked).toEqual(["github.com"]);
  });

  it("accepts a .git suffix, a GitLab subgroup and a wildcard entry", async () => {
    expect(await validateCloneUrl("https://gitlab.com/group/sub/repo.git", HOSTS, PUBLIC)).toMatchObject({
      ok: true,
      host: "gitlab.com",
      ownerRepo: "group/sub/repo",
    });
    expect(
      await validateCloneUrl("https://code.example.com/team/app", ["*.example.com"], PUBLIC),
    ).toMatchObject({ ok: true, host: "code.example.com" });
    // The wildcard never matches its apex.
    expect(await validateCloneUrl("https://example.com/team/app", ["*.example.com"], PUBLIC)).toEqual({
      ok: false,
      code: "clone_host_not_allowed",
    });
  });

  it("refuses a host that is not on the organization's list, before resolving it", async () => {
    const lookup = resolver(["140.82.112.3"]);
    expect(await validateCloneUrl("https://git.evil.example/acme/site", HOSTS, lookup)).toEqual({
      ok: false,
      code: "clone_host_not_allowed",
    });
    expect(await validateCloneUrl("https://github.com/acme/site", [], lookup)).toEqual({
      ok: false,
      code: "clone_host_not_allowed",
    });
    // An address literal is a host like any other: not on the list.
    expect(await validateCloneUrl("https://10.0.0.5/acme/site", HOSTS, lookup)).toEqual({
      ok: false,
      code: "clone_host_not_allowed",
    });
    expect(lookup.asked).toEqual([]);
  });

  it("refuses local and metadata names as refused addresses (the shared rule refuses them before the list)", async () => {
    const lookup = resolver(["140.82.112.3"]);
    for (const url of [
      "https://localhost/acme/site",
      "https://metadata.google.internal/acme/site",
      "https://repo.localhost/acme/site",
    ]) {
      // Even when an admin's list somehow names them.
      expect(
        await validateCloneUrl(url, [...HOSTS, "localhost", "metadata.google.internal"], lookup),
        url,
      ).toEqual({
        ok: false,
        code: "clone_address_refused",
      });
    }
    expect(lookup.asked).toEqual([]);
  });

  it("refuses a listed host whose answer is private, loopback, link-local, metadata, CGNAT or IPv4-mapped", async () => {
    for (const address of [
      "10.0.0.5",
      "127.0.0.1",
      "169.254.169.254",
      "::ffff:10.0.0.1",
      "100.64.0.1",
      "192.168.1.10",
      "::1",
      "fd00::1",
      "0.0.0.0",
    ]) {
      expect(
        await validateCloneUrl("https://github.com/acme/site", HOSTS, resolver([address])),
        address,
      ).toEqual({
        ok: false,
        code: "clone_address_refused",
      });
    }
  });

  it("refuses when ANY answer is refused, even next to a public one (rebinding)", async () => {
    expect(
      await validateCloneUrl("https://github.com/acme/site", HOSTS, resolver(["140.82.112.3", "10.0.0.5"])),
    ).toEqual({ ok: false, code: "clone_address_refused" });
    expect(
      await validateCloneUrl(
        "https://github.com/acme/site",
        HOSTS,
        resolver(["169.254.169.254", "140.82.112.3"]),
      ),
    ).toEqual({ ok: false, code: "clone_address_refused" });
  });

  it("refuses an empty answer and a failed lookup", async () => {
    expect(await validateCloneUrl("https://github.com/acme/site", HOSTS, resolver([]))).toEqual({
      ok: false,
      code: "clone_address_refused",
    });
    expect(
      await validateCloneUrl("https://github.com/acme/site", HOSTS, resolver(new Error("ENOTFOUND"))),
    ).toEqual({ ok: false, code: "clone_address_refused" });
  });

  it("refuses a lookup that never answers within its bound", async () => {
    const never: CloneLookup = () => new Promise(() => {});
    expect(await validateCloneUrl("https://github.com/acme/site", HOSTS, never, { timeoutMs: 20 })).toEqual({
      ok: false,
      code: "clone_address_refused",
    });
  });

  it("refuses any port but 443 on a listed host (the grammar of the list has no ports)", async () => {
    for (const url of ["https://github.com:8443/acme/site", "https://github.com:80/acme/site"]) {
      expect(await validateCloneUrl(url, HOSTS, PUBLIC), url).toEqual({
        ok: false,
        code: "clone_host_not_allowed",
      });
    }
    expect(await validateCloneUrl("https://github.com:443/acme/site", HOSTS, PUBLIC)).toMatchObject({
      ok: true,
      port: 443,
    });
  });

  it("refuses credentials, a query, a fragment, http and a short path with the shape reason", async () => {
    const lookup = resolver(["140.82.112.3"]);
    const cases: Array<[string, string]> = [
      ["https://user:token@github.com/acme/site", "credentials_in_url"],
      ["https://token@github.com/acme/site", "credentials_in_url"],
      ["https://github.com/acme/site?ref=main", "query_not_allowed"],
      ["https://github.com/acme/site#readme", "query_not_allowed"],
      ["http://github.com/acme/site", "https_only"],
      ["ssh://git@github.com/acme/site", "https_only"],
      ["https://github.com/acme", "invalid"],
      ["not a url", "invalid"],
    ];
    for (const [url, reason] of cases) {
      expect(await validateCloneUrl(url, HOSTS, lookup), url).toEqual({
        ok: false,
        code: "clone_url_invalid",
        reason,
      });
    }
    expect(lookup.asked).toEqual([]);
  });
});
