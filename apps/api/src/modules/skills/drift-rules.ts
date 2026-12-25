import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASK_NOTICE_REMINDER_TOOL_NAMES,
  BOOTSTRAP_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  BUILTIN_TOOLS,
  HR_TOOL_NAMES,
  SANDBOX_TOOL_NAMES,
  TASK_TOOL_NAMES,
  WORK_SESSION_FILE_TOOL_NAMES,
  WORK_SESSION_TOOL_NAMES,
} from "@ocw/contracts";

/**
 * Phase 07.26 (D-23) and 07.45 (D-04): the drift rules shared by two consumers, the system-skill drift test
 * (`drift.test.ts`) and the built-in catalog lint (`catalog.test.ts`). One rule set, so a catalog skill is held to the
 * same page, path and tool checks as a system skill. Used by tests only; nothing at runtime imports this module.
 *
 * Paths: whole code spans and Markdown link targets that start with a single `/`; query and fragment cut. They are
 * matched against `apps/web/app` (found from this file's URL, never a host path): route groups like `(app)` are
 * transparent, a literal segment matches only its own folder, a placeholder segment (`<agent-id>`, `‹id›`, `{id}`,
 * `:id`) matches a `[param]` folder, a catch-all `[...x]` / `[[...x]]` folder takes the rest (an optional one also
 * none), and the last folder must hold a `page.tsx`.
 */

export const WEB_APP_DIR = fileURLToPath(new URL("../../../../web/app", import.meta.url));

const isGroup = (name: string) => /^\(.+\)$/.test(name);
const isParam = (name: string) => /^\[[^[\].]+\]$/.test(name);
const isCatchAll = (name: string) => /^\[\.\.\.[^[\]]+\]$/.test(name);
const isOptionalCatchAll = (name: string) => /^\[\[\.\.\.[^[\]]+\]\]$/.test(name);
const isPlaceholder = (segment: string) => /[<{‹]/.test(segment) || segment.startsWith(":");

export const folders = (dir: string): string[] =>
  readdirSync(dir).filter((name) => statSync(path.join(dir, name)).isDirectory());

/** The folder and every route group under it (groups add no URL segment). */
function levels(dir: string): string[] {
  return [
    dir,
    ...folders(dir)
      .filter(isGroup)
      .flatMap((group) => levels(path.join(dir, group))),
  ];
}

const hasPage = (dir: string) => levels(dir).some((level) => existsSync(path.join(level, "page.tsx")));

function matches(dir: string, segments: readonly string[]): boolean {
  const [segment, ...rest] = segments;
  if (segment === undefined) {
    if (hasPage(dir)) return true;
    // An optional catch-all also serves its parent's path.
    return levels(dir).some((level) =>
      folders(level)
        .filter(isOptionalCatchAll)
        .some((name) => hasPage(path.join(level, name))),
    );
  }
  for (const level of levels(dir)) {
    for (const name of folders(level)) {
      const child = path.join(level, name);
      if (isGroup(name) || name.startsWith("_") || name.startsWith("@")) continue;
      if (isCatchAll(name) || isOptionalCatchAll(name)) {
        if (hasPage(child)) return true;
        continue;
      }
      const fits = isPlaceholder(segment) ? isParam(name) : name === segment;
      if (fits && matches(child, rest)) return true;
    }
  }
  return false;
}

/** Whether `p` (a root-relative app path) is a page of the web app under `appDir`. */
export function routeExists(p: string, appDir: string = WEB_APP_DIR): boolean {
  const bare = p.split(/[?#]/)[0] ?? "";
  if (!bare.startsWith("/") || bare.startsWith("//")) return false;
  const segments = bare.split("/").slice(1);
  if (segments.at(-1) === "") segments.pop();
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  return matches(appDir, segments);
}

/** Every `ocw_*` tool name in a text. */
export function toolNamesIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\bocw_[a-z0-9]+(?:_[a-z0-9]+)*/g)].map((m) => m[0]))];
}

/** Root-relative paths: whole code spans and Markdown link targets that start with a single `/`. */
export function rootPaths(markdown: string): string[] {
  const found: string[] = [];
  for (const m of markdown.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1] as string;
    if (span.startsWith("/") && !span.startsWith("//")) found.push(span);
  }
  for (const m of markdown.matchAll(/\]\(([^)\s]*)\)/g)) {
    const target = m[1] as string;
    if (target.startsWith("/") && !target.startsWith("//")) found.push(target);
  }
  return [...new Set(found)];
}

/** The tools the platform has: the built-ins and every catalog tool-name list of the contracts. */
export const KNOWN_TOOLS = new Set<string>([
  ...Object.values(BUILTIN_TOOLS),
  ...TASK_TOOL_NAMES,
  ...HR_TOOL_NAMES,
  ...WORK_SESSION_FILE_TOOL_NAMES,
  ...WORK_SESSION_TOOL_NAMES,
  ...ASK_NOTICE_REMINDER_TOOL_NAMES,
  ...BOOTSTRAP_TOOL_NAMES,
  ...SANDBOX_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
]);
