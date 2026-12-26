import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { personalRulesIgnored, personalSetupLock, personalSetupUnsuitable } from "./personal-setup.js";

let root: string;
let env: Record<string, string>;
const user = (settings: unknown) =>
  writeFileSync(
    join(root, "home", ".claude", "settings.json"),
    typeof settings === "string" ? settings : JSON.stringify(settings),
  );
const project = (settings: unknown) =>
  writeFileSync(join(root, "repo", ".claude", "settings.json"), JSON.stringify(settings));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-personal-")));
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  mkdirSync(join(root, "repo", ".claude"), { recursive: true });
  env = { HOME: join(root, "home") };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("personalSetupUnsuitable", () => {
  it("no file, and ordinary settings, are fine", () => {
    expect(personalSetupUnsuitable(env)).toBe(false);
    user({ model: "opus", enabledPlugins: { a: true }, env: { FOO: "1" }, permissions: { allow: ["Bash"] } });
    expect(personalSetupUnsuitable(env)).toBe(false);
    user({ permissions: { additionalDirectories: [] }, sandbox: { enabled: true } });
    expect(personalSetupUnsuitable(env)).toBe(false);
  });

  it.each([
    [{ apiKeyHelper: "echo k" }],
    [{ awsAuthRefresh: "aws sso login" }],
    [{ env: { ANTHROPIC_API_KEY: "k" } }],
    [{ env: { ANTHROPIC_AUTH_TOKEN: "k" } }],
    [{ env: { ANTHROPIC_BASE_URL: "https://proxy.example" } }],
    [{ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }],
    [{ env: "nonsense" }],
    ["{ not json"],
    ["[]"],
    [{ permissions: { additionalDirectories: ["~/other"] } }],
    [{ permissions: { additionalDirectories: "~/other" } }],
    [{ permissions: "nonsense" }],
    [{ autoMode: { allow: ["everything"] } }],
  ])("%j chooses the login, opens more than the project, or cannot be read", (settings) => {
    user(settings);
    expect(personalSetupUnsuitable(env)).toBe(true);
  });

  it("reads CLAUDE_CONFIG_DIR when Claude Code would", () => {
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "other", "settings.json"), JSON.stringify({ apiKeyHelper: "x" }));
    expect(personalSetupUnsuitable({ ...env, CLAUDE_CONFIG_DIR: join(root, "other") })).toBe(true);
  });
});

describe("personalSetupLock", () => {
  const lock = () => personalSetupLock(join(root, "repo"), env);

  it("turns saved approvals off and never hands one over", () => {
    user({ permissions: { allow: ["Bash(rm *)"], defaultMode: "bypassPermissions" } });
    project({ permissions: { allow: ["Bash(git push *)"] } });
    const l = lock();
    expect(l.allowManagedPermissionRulesOnly).toBe(true);
    expect(Object.keys(l.permissions ?? {})).toEqual(["deny"]);
    expect(JSON.stringify(l)).not.toMatch(/rm \*|git push|bypassPermissions/);
  });

  it("keeps our secret rules and what the owner and the project deny or want to be asked", () => {
    user({ permissions: { deny: ["Bash(curl *)", 7], ask: ["Bash(git push *)"] } });
    project({ permissions: { deny: ["WebFetch"], ask: ["Bash(git push *)"] } });
    const p = lock().permissions;
    expect(p?.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Bash(curl *)", "WebFetch"]));
    expect(p?.ask).toEqual(["Bash(git push *)"]);
  });

  it("a file rule relative to its settings becomes absolute; other rules stay as written", () => {
    user({ permissions: { deny: ["Read(/private/**)", "Read(//etc/**)", "Bash(/usr/bin/x *)"] } });
    project({ permissions: { deny: ["Edit(/dist/**)", "Read(src/**)"] } });
    expect(lock().permissions?.deny).toEqual(
      expect.arrayContaining([
        `Read(/${join(root, "home", ".claude")}/private/**)`,
        "Read(//etc/**)",
        "Bash(/usr/bin/x *)",
        `Edit(/${join(root, "repo")}/dist/**)`,
        "Read(src/**)",
      ]),
    );
  });
});

describe("personalRulesIgnored", () => {
  const q = (answer: () => Promise<unknown>) => ({
    initializationResult: () => Promise.resolve({}),
    listPermissionRules: answer,
  });

  it("is true only for the CLI's own yes", async () => {
    expect(await personalRulesIgnored(q(async () => ({ state: { managedOnly: true, rules: [] } })))).toBe(
      true,
    );
    expect(await personalRulesIgnored(q(async () => ({ state: { managedOnly: false } })))).toBe(false);
    expect(await personalRulesIgnored(q(async () => ({ state: {} })))).toBe(false);
    expect(await personalRulesIgnored(q(async () => undefined))).toBe(false);
  });

  it("an older CLI, an error and no answer in time are all a no", async () => {
    expect(await personalRulesIgnored({ initializationResult: () => Promise.resolve({}) })).toBe(false);
    expect(await personalRulesIgnored(q(() => Promise.reject(new Error("unknown subtype"))))).toBe(false);
    expect(
      await personalRulesIgnored(
        q(() => new Promise(() => undefined)),
        10,
      ),
    ).toBe(false);
  });
});
