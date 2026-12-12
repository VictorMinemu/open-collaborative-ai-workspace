import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
import { describe, expect, it } from "vitest";

/**
 * Phase 07.26 (D-23; AGS4-03): the system skills stay true. Every page path `about-ocw` names must be a page of the web
 * app, and every `ocw_*` tool any shipped skill names must be a tool the platform has. A route or tool that disappears
 * turns this suite red, so a bot never sends a person to a page that is not there or reaches for a tool it cannot have.
 *
 * Paths: whole code spans and Markdown link targets that start with a single `/`; query and fragment cut. They are
 * matched against `apps/web/app` (found from this file's URL, never a host path): route groups like `(app)` are
 * transparent, a literal segment matches only its own folder, a placeholder segment (`<agent-id>`, `‹id›`, `{id}`,
 * `:id`) matches a `[param]` folder, a catch-all `[...x]` / `[[...x]]` folder takes the rest (an optional one also
 * none), and the last folder must hold a `page.tsx`.
 */

const SKILLS_DIR = fileURLToPath(new URL("./system/", import.meta.url));
const WEB_APP_DIR = fileURLToPath(new URL("../../../../web/app", import.meta.url));

const isGroup = (name: string) => /^\(.+\)$/.test(name);
const isParam = (name: string) => /^\[[^[\].]+\]$/.test(name);
const isCatchAll = (name: string) => /^\[\.\.\.[^[\]]+\]$/.test(name);
const isOptionalCatchAll = (name: string) => /^\[\[\.\.\.[^[\]]+\]\]$/.test(name);
const isPlaceholder = (segment: string) => /[<{‹]/.test(segment) || segment.startsWith(":");

const folders = (dir: string): string[] =>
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
function rootPaths(markdown: string): string[] {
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

const shipped = (skill: string, file: string) => readFileSync(path.join(SKILLS_DIR, skill, file), "utf8");

/** Every shipped skill file, as `<skill>/<file>` → text. */
function allShipped(): Map<string, string> {
  const files = new Map<string, string>();
  for (const skill of folders(SKILLS_DIR)) {
    for (const file of readdirSync(path.join(SKILLS_DIR, skill)))
      files.set(`${skill}/${file}`, shipped(skill, file));
  }
  return files;
}

/** The tools the platform has: the built-ins and every catalog tool-name list of the contracts. */
const KNOWN_TOOLS = new Set<string>([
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

describe("system skills drift (D-23)", () => {
  it("every root-relative path in about-ocw and where-to-find.md maps to a route folder under apps/web/app", () => {
    expect(existsSync(path.join(WEB_APP_DIR, "page.tsx")), "the web app folder").toBe(true);
    const missing: string[] = [];
    let checked = 0;
    for (const file of ["SKILL.md", "where-to-find.md"]) {
      for (const p of rootPaths(shipped("about-ocw", file))) {
        checked++;
        if (!routeExists(p)) missing.push(`about-ocw/${file}: ${p}`);
      }
    }
    expect(checked).toBeGreaterThan(5);
    expect(missing, `paths with no page in apps/web/app:\n${missing.join("\n")}`).toEqual([]);
  });

  it("the drift check bites: real pages pass, made-up ones fail", () => {
    expect(routeExists("/agent/<botId>/import")).toBe(true);
    expect(routeExists("/agent")).toBe(true);
    expect(routeExists("/settings/keychain")).toBe(true);
    expect(routeExists("/settings/keychain?tab=keys#top")).toBe(true);
    expect(routeExists("/teams/<unit-id>")).toBe(true);
    expect(routeExists("/chat/ai")).toBe(true);
    expect(routeExists("/nowhere/page")).toBe(false);
    expect(routeExists("/settings/no-such-page")).toBe(false);
    // A literal segment never stands in for a `[param]` folder; a placeholder never for a literal one.
    expect(routeExists("/teams/engineering")).toBe(false);
    expect(routeExists("/settings/<page>")).toBe(false);
    expect(routeExists("/settings/../teams")).toBe(false);
    expect(routeExists("//settings")).toBe(false);
  });

  it("every ocw_* name the skills mention is in BUILTIN_TOOLS or the catalog tool names", () => {
    expect(toolNamesIn("use `ocw_skill_read` then ocw_nope_tool.")).toEqual([
      "ocw_skill_read",
      "ocw_nope_tool",
    ]);
    const unknown: string[] = [];
    let named = 0;
    for (const [key, text] of allShipped()) {
      for (const tool of toolNamesIn(text)) {
        named++;
        if (!KNOWN_TOOLS.has(tool)) unknown.push(`${key}: ${tool}`);
      }
    }
    expect(named).toBeGreaterThan(10);
    expect(unknown, `tools the platform does not have:\n${unknown.join("\n")}`).toEqual([]);
  });

  it("the onboarding skill names ocw_profile_propose, ocw_ask, ocw_automation_propose, ocw_reminder_create and ocw_connector_find", () => {
    const named = new Set(toolNamesIn(shipped("onboarding", "SKILL.md")));
    for (const tool of [
      BUILTIN_TOOLS.profilePropose,
      BUILTIN_TOOLS.ask,
      BUILTIN_TOOLS.automationPropose,
      BUILTIN_TOOLS.reminderCreate,
      BUILTIN_TOOLS.connectorFind,
    ]) {
      expect(named.has(tool), tool).toBe(true);
    }
    expect([...named]).toContain("ocw_connector_find");
  });
});
