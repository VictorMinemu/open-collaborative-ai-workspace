import { describe, expect, it } from "vitest";
import {
  MODULE_CATALOG,
  MODULE_EXCLUDED,
  ModuleAccessView,
  ModuleId,
  modulePatternOf,
  SetModuleAccessRequest,
} from "./module-access";
import {
  PERMISSION_SURFACE,
  Permission,
  PermissionPattern,
  permissionMatches,
  WORK_SESSION_GRAINS,
} from "./permissions";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";

/** The modules whose patterns match `perm`. */
const modulesMatching = (perm: Permission) =>
  ModuleId.options.filter((m) => MODULE_CATALOG[m].patterns.some((p) => permissionMatches(p, perm)));

describe("module catalog (Phase 07.3, ADR-0024)", () => {
  it("never matches an admin- or runtime-surface grain, nor an excluded one", () => {
    for (const perm of Permission.options) {
      const surface = PERMISSION_SURFACE[perm];
      if (surface === "admin" || surface === "runtime" || MODULE_EXCLUDED.includes(perm)) {
        expect(modulesMatching(perm), perm).toEqual([]);
      }
    }
    // The named examples: device hygiene and governance are never module grains.
    for (const perm of ["device.revoke", "device.read", "bot.manage", "work_zone.manage"] as const) {
      expect(modulesMatching(perm), perm).toEqual([]);
    }
  });

  it("classifies every Work Zone, Bots and ai_chat. grain: one module or MODULE_EXCLUDED (Phase 8 guard)", () => {
    for (const perm of Permission.options) {
      const surface = PERMISSION_SURFACE[perm];
      if (surface !== "workzone" && surface !== "bots" && !perm.startsWith("ai_chat.")) continue;
      const owners = modulesMatching(perm);
      const excluded = MODULE_EXCLUDED.includes(perm);
      expect(owners.length + (excluded ? 1 : 0), `${perm} must be classified exactly once`).toBe(1);
    }
  });

  it("classifies all fifteen session decisions under the existing Work Zone deny pattern", () => {
    for (const permission of Object.values(WORK_SESSION_GRAINS)) {
      expect(modulesMatching(permission), permission).toEqual(["work_zone"]);
      expect(permissionMatches("work_session.*", permission)).toBe(true);
      expect(MODULE_EXCLUDED).not.toContain(permission);
    }
  });

  it("Work Zone off also stops project creation; sub-team governance belongs to no module (Phase 07.22, D-01, D-03)", () => {
    expect(MODULE_CATALOG.work_zone.patterns).toContain("work_project.create");
    expect(modulesMatching("work_project.create")).toEqual(["work_zone"]);
    expect(MODULE_EXCLUDED).not.toContain("work_project.create");
    expect(modulesMatching("unit.subunits.manage")).toEqual([]);
    // Governance of team projects stays out of every module (unchanged since 07.9).
    expect(modulesMatching("work_project.manage")).toEqual([]);
  });

  it("patterns parse, every module has one, every entry is its own module's, no grain is in two modules", () => {
    for (const m of ModuleId.options) {
      const { patterns, entry, label, description } = MODULE_CATALOG[m];
      expect(patterns.length, m).toBeGreaterThan(0);
      expect(label.length, m).toBeGreaterThan(0);
      expect(description.length, m).toBeGreaterThan(10);
      for (const p of patterns) expect(PermissionPattern.safeParse(p).success, `${m}: ${p}`).toBe(true);
      expect(new Set(patterns).size, m).toBe(patterns.length);
      expect(modulesMatching(entry), `${m}: entry ${entry}`).toEqual([m]);
    }
    for (const perm of Permission.options) expect(modulesMatching(perm).length, perm).toBeLessThanOrEqual(1);
    // Excluded grains are real grains, listed once.
    for (const perm of MODULE_EXCLUDED) expect(Permission.options, perm).toContain(perm);
    expect(new Set(MODULE_EXCLUDED).size).toBe(MODULE_EXCLUDED.length);
  });

  it("is exactly the agreed catalog (P-03)", () => {
    // Phase 07.8 (07.8-30, D-09): Sandbox and Browser appended after Memory; 07.13.1.1.5 (D-04): Dictation;
    // 07.19 (D-25): HR; 07.27 (D-10, D-19): Skills. 07.37 adds Mini apps.
    expect(ModuleId.options).toEqual([
      "work_zone",
      "ai_chats",
      "bots",
      "memory",
      "sandbox",
      "browser",
      "dictation",
      "hr",
      "skills",
      "mini_apps",
    ]);
    // Phase 07.19 (D-25, ADR-0054): HR off hides My HR and the panel; one deny row for `hr.*`.
    expect(MODULE_CATALOG.hr).toEqual({
      label: "HR",
      description: "Pay terms, the monthly pay run and payouts",
      entry: "hr.read",
      patterns: ["hr.*"],
    });
    expect(modulesMatching("hr.read")).toEqual(["hr"]);
    expect(modulesMatching("hr.manage")).toEqual(["hr"]);
    expect(modulePatternOf("hr.*")).toBe("hr");
    expect(modulePatternOf("hr.read")).toBeNull();
    expect(MODULE_CATALOG.dictation).toEqual({
      label: "Dictation",
      description: "Speak instead of typing in every message box",
      entry: "dictation.use",
      patterns: ["dictation.*"],
    });
    expect(modulesMatching("dictation.use")).toEqual(["dictation"]);
    // Phase 07.22 (07.22-01, D-01, ADR-0058): Work Zone off for a unit also stops creating projects there.
    expect(MODULE_CATALOG.work_zone).toMatchObject({
      entry: "work_session.read",
      patterns: ["work_session.*", "device.pair", "device.use", "device.full_access", "work_project.create"],
    });
    expect(MODULE_CATALOG.ai_chats).toMatchObject({ entry: "ai_chat.read", patterns: ["ai_chat.*"] });
    // Phase 07.4 (07.4-01): Bots off also hides member connections and keychain use.
    expect(MODULE_CATALOG.bots).toMatchObject({
      entry: "bot.read",
      patterns: [
        "bot.read",
        "bot.create_personal",
        "bot.delegate_propose",
        "bot.delegate_create",
        "bot.delegate_configure",

        "bot.configure",
        "bot.internet",
        "bot.tool.use",
        "connector.connect",
        "vault.use",
        // Phase 07.6 (07.6-01, P-05): automations live under Bots.
        "automation.create",
        "automation.webhook",
        // Phase 07.7 (07.7-01, ADR-0027): the Bots switch also stops consults between bots.
        "agent.message",
        // Phase 34 (34-02, D-01): the Bots switch also stops a member's own WhatsApp for their agent.
        "messaging.personal",
      ],
    });
    expect(MODULE_CATALOG.bots.patterns).toHaveLength(14);
    expect(modulesMatching("messaging.personal")).toEqual(["bots"]);
    expect(modulesMatching("messaging.manage")).toEqual([]);
    expect(modulesMatching("agent.message")).toEqual(["bots"]);
    expect(modulesMatching("connector.connect")).toEqual(["bots"]);
    expect(modulesMatching("vault.use")).toEqual(["bots"]);
    // Governance grains of the team surface stay out of every module (like bot.manage_unit).
    expect(modulesMatching("vault.manage")).toEqual([]);
    expect(modulesMatching("agent_template.manage")).toEqual([]);
    // Phase 07.2 (07.2-01): memory files, all three grains (read, write, promote).
    expect(MODULE_CATALOG.memory).toMatchObject({
      label: "Memory",
      entry: "memory.read",
      patterns: ["memory.*"],
    });
    expect(modulesMatching("memory.read")).toEqual(["memory"]);
    expect(modulesMatching("memory.write")).toEqual(["memory"]);
    expect(modulesMatching("memory.promote")).toEqual(["memory"]);
    expect([...MODULE_EXCLUDED].sort()).toEqual(
      [
        "device.read",
        "device.update",
        "device.revoke",
        "device.maintain",
        "device.terminal",
        "device.link",
        "bot.manage",
        "bot.manage_unit",
        "agent_card.approve",
        "local_folder.use",
        "local_folder.transfer",
      ].sort(),
    );
  });

  it("ModuleId lists skills; its patterns are skill.create and skill.use and its entry grain is skill.use; skill.publish, skill.enforce and skill.manage stay outside every module", () => {
    expect(ModuleId.options.at(-2)).toBe("skills");
    expect(ModuleId.options.at(-1)).toBe("mini_apps");
    expect(MODULE_CATALOG.skills).toEqual({
      label: "Skills",
      description: "Make, share and use skills with agents, AI chats and the Work Zone.",
      entry: "skill.use",
      patterns: ["skill.create", "skill.use"],
    });
    expect(modulesMatching("skill.create")).toEqual(["skills"]);
    expect(modulesMatching("skill.use")).toEqual(["skills"]);
    // D-10: the switch removes a person's own use and creation; publishing, requiring and governance are not module
    // grains (a required skill still applies while the module is off).
    for (const perm of ["skill.publish", "skill.enforce", "skill.manage"] as const) {
      expect(modulesMatching(perm), perm).toEqual([]);
    }
    expect(MODULE_EXCLUDED).not.toContain("skill.create");
    expect(MODULE_EXCLUDED).not.toContain("skill.use");
    expect(modulePatternOf("skill.create")).toBe("skills");
    expect(modulePatternOf("skill.use")).toBe("skills");
    expect(modulePatternOf("skill.*")).toBeNull();
  });

  it("modulePatternOf names the module of an exact catalog pattern, null otherwise", () => {
    expect(modulePatternOf("ai_chat.*")).toBe("ai_chats");
    expect(modulePatternOf("work_session.*")).toBe("work_zone");
    expect(modulePatternOf("device.pair")).toBe("work_zone");
    expect(modulePatternOf("bot.tool.use")).toBe("bots");
    expect(modulePatternOf("agent.message")).toBe("bots");
    expect(modulePatternOf("memory.*")).toBe("memory");
    expect(modulePatternOf("sandbox.*")).toBe("sandbox");
    expect(modulePatternOf("browser.*")).toBe("browser");
    expect(modulePatternOf("dictation.*")).toBe("dictation");
    expect(modulePatternOf("dictation.use")).toBeNull();
    expect(modulePatternOf("browser.watch")).toBeNull();
    expect(modulePatternOf("memory.read")).toBeNull();
    expect(modulePatternOf("device.revoke")).toBeNull();
    // Exact pattern, not a match: a hand-written grain under a catalog prefix is not a catalog row.
    expect(modulePatternOf("ai_chat.use")).toBeNull();
    expect(modulePatternOf("bot.*")).toBeNull();
    expect(modulePatternOf("nope")).toBeNull();
  });
});

describe("Sandbox and Browser modules (Phase 07.8, D-09, D-12, P-05)", () => {
  it("are ordinary catalog modules with the UI-SPEC copy, one pattern each and no exclusion", () => {
    expect(MODULE_CATALOG.sandbox).toEqual({
      label: "Sandbox",
      description: "Bots get their own workspace to keep files and run commands",
      entry: "sandbox.use",
      patterns: ["sandbox.*"],
    });
    expect(MODULE_CATALOG.browser).toEqual({
      label: "Browser",
      description: "Bots open web pages in a real browser that people can watch and sign in to",
      entry: "browser.use",
      patterns: ["browser.*"],
    });
    for (const perm of MODULE_EXCLUDED) {
      expect(perm.startsWith("sandbox.") || perm.startsWith("browser."), perm).toBe(false);
    }
  });

  it("every sandbox. and browser. grain belongs to exactly its module", () => {
    const sandbox = Permission.options.filter((p) => p.startsWith("sandbox."));
    const browserGrains = Permission.options.filter((p) => p.startsWith("browser."));
    expect(sandbox).toEqual(["sandbox.use", "sandbox.files"]);
    expect(browserGrains).toEqual(["browser.use", "browser.watch", "browser.control"]);
    for (const p of sandbox) expect(modulesMatching(p), p).toEqual(["sandbox"]);
    for (const p of browserGrains) expect(modulesMatching(p), p).toEqual(["browser"]);
  });

  it("C-05 does not apply to 07.8: no sandbox or browser grain is added to an existing module", () => {
    expect(MODULE_CATALOG.work_zone.patterns).toEqual([
      "work_session.*",
      "device.pair",
      "device.use",
      "device.full_access",
      // Phase 07.22 (07.22-01): project creation, not a sandbox or browser grain.
      "work_project.create",
    ]);
    expect(MODULE_CATALOG.ai_chats.patterns).toEqual(["ai_chat.*"]);
    expect(MODULE_CATALOG.bots.patterns).toEqual([
      "bot.read",
      "bot.create_personal",
      "bot.delegate_propose",
      "bot.delegate_create",
      "bot.delegate_configure",

      "bot.configure",
      "bot.internet",
      "bot.tool.use",
      "connector.connect",
      "vault.use",
      // Phase 07.6 (07.6-01, P-05) appended the two automation grains after 07.8: for 07.6, C-05 does apply (a Bots-off
      // rule set written before 07.6 holds 7 rows and needs the 2 new ones, like 07.4-14's backfill).
      "automation.create",
      "automation.webhook",
      // Phase 07.7 (07.7-01, ADR-0027, D-14): consults join Bots; 07.7-02's data-only backfill adds the 10th deny row to
      // every complete 9-row Bots-off set, so those sets stay "off" instead of turning "custom".
      "agent.message",
      // Phase 34 (34-02, D-01): a member's own WhatsApp for their agent.
      "messaging.personal",
    ]);
    expect(MODULE_CATALOG.memory.patterns).toEqual(["memory.*"]);
    for (const m of ["work_zone", "ai_chats", "bots", "memory"] as const) {
      for (const p of [
        "sandbox.use",
        "sandbox.files",
        "browser.use",
        "browser.watch",
        "browser.control",
      ] as const) {
        expect(modulesMatching(p), `${m}: ${p}`).not.toContain(m);
      }
    }
  });
});

describe("module-access API schemas", () => {
  it("SetModuleAccessRequest accepts everyone and user subjects", () => {
    expect(
      SetModuleAccessRequest.parse({
        module: "bots",
        scopeUnitId: null,
        subject: { kind: "everyone" },
        enabled: false,
      }),
    ).toEqual({ module: "bots", scopeUnitId: null, subject: { kind: "everyone" }, enabled: false });
    expect(
      SetModuleAccessRequest.safeParse({
        module: "work_zone",
        scopeUnitId: id,
        subject: { kind: "user", userId: id },
        enabled: true,
      }).success,
    ).toBe(true);
  });

  it("SetModuleAccessRequest refuses unknown modules, malformed subjects and non-boolean enabled", () => {
    const base = { module: "bots", scopeUnitId: null, subject: { kind: "everyone" }, enabled: false };
    for (const bad of [
      { ...base, module: "chat" },
      { ...base, subject: { kind: "user" } },
      { ...base, subject: { kind: "everyone", userId: id } },
      { ...base, subject: { kind: "role", roleId: "admin" } },
      { ...base, enabled: "false" },
      { ...base, scopeUnitId: "not-a-uuid" },
    ]) {
      expect(SetModuleAccessRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("ModuleAccessView parses a minimal organization view", () => {
    const view = {
      scope: { scopeUnitId: null, name: "Autofy Labs" },
      modules: [
        { module: "work_zone", state: "on", inherited: null },
        { module: "ai_chats", state: "custom", inherited: null },
        { module: "bots", state: "off", inherited: null },
      ],
      people: [
        {
          userId: id,
          displayName: "Dana Dev",
          avatarUrl: null,
          canEdit: true,
          modules: [
            { module: "bots", state: "off", inherited: { scopeUnitId: id, name: "IT", state: "off" } },
          ],
        },
      ],
      overrides: [],
      unitBotCount: 0,
    };
    expect(ModuleAccessView.parse(view)).toEqual(view);
    expect(ModuleAccessView.safeParse({ ...view, unitBotCount: -1 }).success).toBe(false);
  });
});

describe("Phase 34 personal WhatsApp under the Bots switch (34-02, D-01)", () => {
  it("a Bots deny rule at a unit or for a person denies messaging.personal and leaves the org messaging grains alone", () => {
    // One deny row per catalog pattern is what turns Bots off (ADR-0024): the rows cover messaging.personal.
    const botsOff = MODULE_CATALOG.bots.patterns;
    expect(botsOff.some((p) => permissionMatches(p, "messaging.personal"))).toBe(true);
    for (const grain of [
      "messaging.manage",
      "messaging.assign",
      "messaging.read",
      "messaging.reply",
    ] as const)
      expect(
        botsOff.some((p) => permissionMatches(p, grain)),
        grain,
      ).toBe(false);
    expect(modulePatternOf("messaging.personal")).toBe("bots");
    expect(MODULE_EXCLUDED).not.toContain("messaging.personal");
  });
});
