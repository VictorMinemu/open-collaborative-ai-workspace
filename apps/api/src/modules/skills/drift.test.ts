import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { folders, KNOWN_TOOLS, rootPaths, routeExists, toolNamesIn, WEB_APP_DIR } from "./drift-rules";

/**
 * Phase 07.26 (D-23; AGS4-03): the system skills stay true. Every page path `about-ocw` names must be a page of the web
 * app, and every `ocw_*` tool any shipped skill names must be a tool the platform has. A route or tool that disappears
 * turns this suite red, so a bot never sends a person to a page that is not there or reaches for a tool it cannot have.
 *
 * The rules themselves (`routeExists`, `rootPaths`, `toolNamesIn`, `KNOWN_TOOLS`) live in `drift-rules.ts`, shared
 * with the catalog lint.
 */

const SKILLS_DIR = fileURLToPath(new URL("./system/", import.meta.url));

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
});
