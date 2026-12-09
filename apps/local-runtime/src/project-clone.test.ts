import { describe, expect, it } from "vitest";
import { CLONE_GIT_FIXED_RELEASES, cloneArgs, gitVersionSupportsClone } from "./project-clone.js";

/**
 * 07.22 fix-ups (07.22-CLONE-GIT-VERSION.md): a device copies only with a git that carries the November 2026 fixes.
 * CVE-2026-111760 reaches a plain, non-recursive clone and no configuration neutralises it, so the gate is the first
 * fixed release of each maintained line (2.50.2, 2.51.3, 2.52.1, 2.53.1, 2.54.1, 2.55.1, 2.56.1) and anything newer.
 */
describe("gitVersionSupportsClone (CVE-2026-111760 fixed releases)", () => {
  it("accepts the first fixed release of each maintained line and later ones on that line", () => {
    for (const [maj, min, patch] of CLONE_GIT_FIXED_RELEASES) {
      expect(gitVersionSupportsClone(`git version ${maj}.${min}.${patch}`), `${min}.${patch}`).toBe(true);
      expect(gitVersionSupportsClone(`git version ${maj}.${min}.${patch + 1}`), `${min}.${patch + 1}`).toBe(
        true,
      );
      expect(gitVersionSupportsClone(`git version ${maj}.${min}.${patch - 1}`), `${min}.${patch - 1}`).toBe(
        false,
      );
    }
    expect(gitVersionSupportsClone("git version 2.56.1")).toBe(true);
    expect(gitVersionSupportsClone("git version 2.50.2")).toBe(true);
  });

  it("refuses every release before the fix, including the old 2.45.1 floor and distro version strings", () => {
    for (const v of [
      "2.56.0",
      "2.55.0",
      "2.54.0 (Apple Git-157)",
      "2.51.2",
      "2.50.1",
      "2.49.1",
      "2.45.1",
      "2.43.0", // Ubuntu 24.04: backports keep the version string
      "2.39.5", // Debian 12
      "2.39.5 (Apple Git-154)",
      "2.34.1",
    ]) {
      expect(gitVersionSupportsClone(`git version ${v}`), v).toBe(false);
    }
  });

  it("accepts later lines and later majors", () => {
    expect(gitVersionSupportsClone("git version 2.57.0")).toBe(true);
    expect(gitVersionSupportsClone("git version 2.100.0.windows.1")).toBe(true);
    expect(gitVersionSupportsClone("git version 3.0.0")).toBe(true);
    expect(gitVersionSupportsClone("git version 2.56.1.windows.1")).toBe(true);
  });

  it("refuses what it cannot read", () => {
    expect(gitVersionSupportsClone("garbage")).toBe(false);
    expect(gitVersionSupportsClone("git version 2.56")).toBe(false);
    expect(gitVersionSupportsClone("")).toBe(false);
    expect(gitVersionSupportsClone(null)).toBe(false);
    expect(gitVersionSupportsClone(undefined)).toBe(false);
  });
});

describe("cloneArgs: the hermetic settings (07.22-CLONE-GIT-VERSION.md)", () => {
  const target = { host: "github.com", port: 443, address: "140.82.121.4" };
  const args = cloneArgs(target, "https://github.com/acme/site", "/tmp/x", [["http.sslVerify", "false"]]);
  const settings = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));

  it("turns off bundle URIs and checks every object the server sends", () => {
    expect(settings).toContain("transfer.bundleURI=false");
    expect(settings).toContain("transfer.fsckObjects=true");
    expect(settings).toContain("fetch.fsckObjects=true");
  });

  it("keeps every fixed setting after the test-only pairs, so none can be overridden", () => {
    expect(settings[0]).toBe("http.sslVerify=false");
    for (const s of [
      "credential.helper=",
      "core.askPass=",
      "protocol.allow=never",
      "protocol.https.allow=always",
      "protocol.file.allow=never",
      "http.followRedirects=false",
      "submodule.recurse=false",
      "http.curloptResolve=github.com:443:140.82.121.4",
    ]) {
      expect(settings.indexOf(s), s).toBeGreaterThan(0);
    }
    const clone = args.indexOf("clone");
    expect(args.slice(clone)).toEqual([
      "clone",
      "--quiet",
      "--no-recurse-submodules",
      "--template=",
      "--single-branch",
      "--depth",
      "1",
      "--",
      "https://github.com/acme/site",
      "/tmp/x",
    ]);
  });
});
