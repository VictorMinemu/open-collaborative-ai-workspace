// Shared by the source, service, browser and Agent Channel. Never normalize a
// requested name into a different file or redact bytes that will be compared.
import { z } from "zod";
import { detectSensitive, hasBlockingFinding, redactSecrets } from "./sensitive-data";
import {
  canonicalFileName,
  isWindowsReservedName,
  WorkSessionFilePath,
  workSessionFilePathRefusal,
} from "./work-session-files";

export const FOLDER_LIMITS = {
  path: 512,
  depth: 32,
  read: 65536,
  write: 32768,
  approval: 32768,
  list: 100,
  query: 128,
  matches: 25,
  snippet: 256,
  nodes: 2000,
  scan: 8 * 1024 * 1024,
  searchMs: 3000,
  file: 1024 * 1024,
  archive: 24 * 1024 * 1024,
  scanMs: 60000,
  capacity: 256 * 1024 * 1024,
  confirmationMs: 60000,
  claimMs: 900000,
  executionMs: 120000,
  renewMs: 30000,
  abandonedMs: 86400000,
  retentionMs: 7 * 86400000,
} as const;
const encoder = new TextEncoder();
export function folderBytes(s: string) {
  return encoder.encode(s).byteLength;
}
const protectedName =
  /^(?:\.ocw(?:[-.].*)?|\.env(?:\..*)?|\.ssh|\.gnupg|\.gpg|\.aws|\.azure|\.kube|\.docker|\.config|\.local|\.secrets?|\.git(?:config|modules|credentials|attributes)?|\.git-credentials|\.hg|\.svn|\.mcp\.json|\.cursor|\.vscode|\.idea|\.opencode|\.claude|\.codex|\.npm|\.yarnrc.*|\.bashrc|\.zshrc|\.profile|agents(?:\.override)?\.md|claude\.md|gemini\.md|opencode\.jsonc?|auth\.json|secrets?(?:\..*)?|keychains?|\.ds_store)$/;
const hostLocation =
  /(?:^|[\s"'=(\x60:,;[{<>|])(?:\/(?![/*\s])[^\s]|~\/|[a-z]:[\\/]|\\\\[^\s]|file:\/\/)|\/(?:Users|home|private|tmp|etc|var|Volumes)\//i;
const opaqueSecret =
  /(?:\bBearer\s+[\w.-]{12,}|\bocwd_[a-z0-9_-]{8,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)/i;
function safeString(s: string) {
  return (
    s.isWellFormed() &&
    // A standalone closing tag is not an absolute path. Keep a boundary for any following path.
    !hostLocation.test(s.replace(/<\/[A-Za-z][\w-]*>/g, ">")) &&
    !opaqueSecret.test(s) &&
    redactSecrets(s) === s &&
    !hasBlockingFinding(detectSensitive(s).findings)
  );
}
export function folderTextAllowed(s: string, limit: number = FOLDER_LIMITS.file) {
  if (s.length > limit || folderBytes(s) > limit || !safeString(s)) return false;
  for (const c of s) {
    const code = c.codePointAt(0) ?? 0;
    if (
      (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
      (code >= 127 && code <= 159) ||
      code === 0xfeff
    )
      return false;
  }
  return !/[\u202a-\u202e\u2066-\u2069]/.test(s);
}
export function decodeFolderText(bytes: Uint8Array, limit: number = FOLDER_LIMITS.file): string | null {
  if (bytes.length > limit) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return folderTextAllowed(text, limit) ? text : null;
  } catch {
    return null;
  }
}
export function folderPathRefusal(path: string): "invalid" | "protected" | null {
  if (
    !WorkSessionFilePath.safeParse(path).success ||
    folderBytes(path) > FOLDER_LIMITS.path ||
    path !== path.normalize("NFKC") ||
    /[<>|"?*]/.test(path)
  )
    return "invalid";
  const segments = path.split("/");
  if (segments.length > FOLDER_LIMITS.depth) return "invalid";
  for (const raw of segments) {
    const part = canonicalFileName(raw);
    if (
      folderBytes(raw) > 255 ||
      isWindowsReservedName(part) ||
      isWindowsReservedName(part.split(".")[0]!.trimEnd())
    )
      return "invalid";
    if (workSessionFilePathRefusal(part) || protectedName.test(part) || !safeString(raw)) return "protected";
  }
  return null;
}
export const FolderPath = z.string().refine((path) => folderPathRefusal(path) === null);
export const FolderAlias = z
  .string()
  .min(1)
  .max(64)
  .refine((name) => name.trim() === name && !name.includes("/") && folderPathRefusal(name) === null);
export const FolderSha256 = z.string().regex(/^[a-f0-9]{64}$/);
export function folderTreeAllowed(paths: readonly string[]) {
  if (paths.length > FOLDER_LIMITS.nodes) return false;
  const files = new Set<string>(),
    dirs = new Map<string, string>();
  for (const path of paths) {
    if (folderPathRefusal(path)) return false;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const name = parts.slice(0, i).join("/"),
        key = canonicalFileName(name);
      if (files.has(key) || (dirs.has(key) && dirs.get(key) !== name)) return false;
      dirs.set(key, name);
    }
    const key = canonicalFileName(path);
    if (dirs.has(key) || files.has(key)) return false;
    files.add(key);
  }
  return true;
}
