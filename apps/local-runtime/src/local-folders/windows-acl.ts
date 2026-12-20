// ADR-0107: Windows has no mode bits or uid in `fs.Stats`. Who may replace the
// folder helper is decided from the security descriptors (SDDL) of the helper
// file and its directory instead, read once per identity through the system's
// own PowerShell (`Get-Acl`). SDDL is locale-independent.
import { execFile } from "node:child_process";
import { win32 } from "node:path";

/** LocalSystem, Administrators and TrustedInstaller may always write; so may the current user. */
const TRUSTED = new Set([
  "SY",
  "BA",
  "S-1-5-18",
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
]);
const CODES: Record<string, number> = {
  GA: 0x10000000,
  GW: 0x40000000,
  GR: 0x80000000,
  GX: 0x20000000,
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
  SD: 0x10000,
  RC: 0x20000,
  WD: 0x40000,
  WO: 0x80000,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
};
/** Generic all/write, write DAC/owner, delete, write data/append/EA/attributes, delete child. */
const WRITE = 0x10000000 | 0x40000000 | 0x40000 | 0x80000 | 0x10000 | 0x2 | 0x4 | 0x10 | 0x40 | 0x100;

function rights(text: string): number | null {
  if (/^0x[0-9a-f]{1,8}$/i.test(text)) return Number.parseInt(text, 16);
  if (!text || text.length % 2) return null;
  let mask = 0;
  for (let i = 0; i < text.length; i += 2) {
    const bit = CODES[text.slice(i, i + 2)];
    if (bit === undefined) return null;
    mask |= bit;
  }
  return mask;
}

/** True only if the owner is trusted and no other principal is allowed to write,
 * delete, change permissions or take ownership. Anything unparsed is refused. */
export function sddlTrustedWriters(sddl: string, user: string): boolean {
  const parts =
    /^O:([A-Z]{2}|S-1-[0-9-]+)(?:G:(?:[A-Z]{2}|S-1-[0-9-]+))?D:([A-Z]*)((?:\([^()]*\))*)(?:S:.*)?$/.exec(
      sddl,
    );
  if (!parts || !/^S-1-[0-9-]+$/.test(user)) return false;
  const trusted = (sid: string) => TRUSTED.has(sid) || sid === user;
  if (!trusted(parts[1]!) || /NO_ACCESS_CONTROL/.test(parts[2]!)) return false;
  const aces = parts[3]!.match(/\(([^()]*)\)/g) ?? [];
  for (const raw of aces) {
    const [type, flags = "", mask = "", , , sid = ""] = raw.slice(1, -1).split(";");
    if (type === "D") continue;
    if (type !== "A") return false;
    // An inherit-only entry (CREATOR OWNER) applies to children, never to this object.
    const flagList: string[] = flags.match(/.{1,2}/g) ?? [];
    if (flagList.includes("IO")) continue;
    if (trusted(sid)) continue;
    const bits = rights(mask);
    if (bits === null || bits & WRITE) return false;
  }
  return true;
}

export type WindowsAclReader = (paths: string[]) => Promise<{ user: string; sddl: string[] }>;

/** The system PowerShell from a validated `SystemRoot`. Paths travel in the
 * environment as JSON, never in the command line. */
export const readWindowsAcl: WindowsAclReader = (paths) =>
  new Promise((resolve, reject) => {
    const root = process.env.SystemRoot;
    const systemRoot = root && win32.isAbsolute(root) && !root.startsWith("\\\\") ? root : "C:\\Windows";
    const script =
      "$ErrorActionPreference='Stop';$t=@(ConvertFrom-Json $env:OCW_ACL_TARGETS);" +
      "$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
      "[Console]::Out.Write((ConvertTo-Json -Compress @{user=$u;sddl=@($t|ForEach-Object{(Get-Acl -LiteralPath $_).Sddl})}))";
    execFile(
      win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        env: { SystemRoot: systemRoot, OCW_ACL_TARGETS: JSON.stringify(paths) },
        timeout: 20_000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const out = JSON.parse(stdout) as { user?: unknown; sddl?: unknown };
          const sddl = Array.isArray(out.sddl) ? out.sddl : [out.sddl];
          if (
            typeof out.user !== "string" ||
            sddl.length !== paths.length ||
            sddl.some((s) => typeof s !== "string")
          )
            throw new Error("acl");
          resolve({ user: out.user, sddl: sddl as string[] });
        } catch (e) {
          reject(e);
        }
      },
    );
  });
