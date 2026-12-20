// ADR-0107: who may replace the Windows folder helper, decided from SDDL on every OS.
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadFolderHelper, sha256 } from "./native.js";
import { sddlTrustedWriters, type WindowsAclReader } from "./windows-acl.js";

const USER = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER = "S-1-5-21-1111111111-2222222222-3333333333-1002";

describe("trusted writers", () => {
  it.each([
    ["a per-user install", `O:${USER}G:${USER}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER})`],
    [
      "Program Files",
      "O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GA;;;CO)",
    ],
    ["read and execute for everyone", `O:BAD:(A;;FA;;;BA)(A;;FRFX;;;WD)(A;;0x1200a9;;;AC)`],
    ["an explicit deny", `O:${USER}D:(D;;FA;;;${OTHER})(A;;FA;;;${USER})`],
    ["inherit-only write for others", `O:${USER}D:(A;;FA;;;${USER})(A;OICIIO;FA;;;BU)`],
  ])("accepts %s", (_, sddl) => {
    expect(sddlTrustedWriters(sddl, USER)).toBe(true);
  });

  it.each([
    ["another owner", `O:${OTHER}D:(A;;FA;;;${USER})`],
    ["modify for Users", `O:${USER}D:(A;;FA;;;${USER})(A;;0x1301bf;;;BU)`],
    ["full control for Everyone", `O:BAD:(A;;FA;;;BA)(A;;FA;;;WD)`],
    ["generic write", `O:BAD:(A;;GW;;;AU)`],
    ["write DAC", `O:BAD:(A;;RCWD;;;${OTHER})`],
    ["take ownership", `O:BAD:(A;;WO;;;${OTHER})`],
    ["delete", `O:BAD:(A;;SD;;;${OTHER})`],
    ["delete child", `O:BAD:(A;;DT;;;${OTHER})`],
    ["append data", "O:BAD:(A;;0x4;;;BU)"],
    ["a null DACL", "O:BAD:NO_ACCESS_CONTROL"],
    ["an unknown right", "O:BAD:(A;;ZZ;;;BU)"],
    ["an object ACE", "O:BAD:(OA;;FA;;;BU)"],
    ["a callback ACE", "O:BAD:(XA;;FR;;;BU)"],
    ["garbage", "not an sddl"],
    ["an invalid user", "O:BAD:(A;;FA;;;BA)"],
  ])("refuses %s", (name, sddl) => {
    expect(sddlTrustedWriters(sddl, name === "an invalid user" ? "nobody" : USER)).toBe(false);
  });
});

describe("loading the Windows helper", () => {
  async function install() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ocw-win-helper-")));
    const bytes = Buffer.from("MZ fake helper");
    await writeFile(join(dir, "ocw-folders.exe"), bytes, { mode: 0o644 });
    const metadata = { platform: "win32", arch: "x64", protocol: 1, sha256: sha256(bytes) };
    return { dir, metadata };
  }
  const host = (readAcl: WindowsAclReader) => ({ platform: "win32" as const, arch: "x64", readAcl });

  it("loads only when the helper and its directory have trusted writers", async () => {
    const { dir, metadata } = await install();
    const trusted = `O:${USER}D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER})`;
    const readAcl = vi.fn<WindowsAclReader>(async (paths) => ({
      user: USER,
      sddl: paths.map(() => trusted),
    }));
    expect(await loadFolderHelper(dir, metadata, host(readAcl))).toBeTruthy();
    expect(readAcl).toHaveBeenCalledWith([dir, join(dir, "ocw-folders.exe")]);
    expect(await loadFolderHelper(dir, { ...metadata, sha256: sha256("other") }, host(readAcl))).toBeNull();
  });

  it("refuses a writable helper, a writable directory or an unreadable ACL", async () => {
    const { dir, metadata } = await install();
    const good = `O:${USER}D:(A;;FA;;;${USER})`;
    const open = `O:${USER}D:(A;;FA;;;${USER})(A;;0x1301bf;;;BU)`;
    for (const sddl of [[good, open], [open, good], [good]])
      expect(
        await loadFolderHelper(
          dir,
          metadata,
          host(async () => ({ user: USER, sddl })),
        ),
      ).toBeNull();
    expect(
      await loadFolderHelper(
        dir,
        metadata,
        host(async () => {
          throw new Error("powershell missing");
        }),
      ),
    ).toBeNull();
  });
});
