import { z } from "zod";
import { Id } from "./common";
import type { Permission } from "./permissions";

/**
 * Module access (Phase 07.3, ADR-0024). A module is not a feature flag: turning one off for the organization, a unit or
 * a person writes one ordinary explicit deny rule per catalog pattern, and the one resolver decides it (deny beats every
 * role, unit rules reach the unit's subtree). The web hides what the API already refuses.
 */

export const ModuleId = z.enum([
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
export type ModuleId = z.infer<typeof ModuleId>;

export interface ModuleDefinition {
  label: string;
  description: string;
  /** The grain the web checks to show the module at all. */
  entry: Permission;
  /** Each a valid `PermissionPattern`; one deny row per pattern turns the module off. */
  patterns: readonly string[];
}

/**
 * Exact grains per module. Work Zone keeps device hygiene (`device.read`, `.update`, `.revoke`, `.maintain`) out, so a
 * member whose Work Zone is off can still see, unshare, revoke and update the coding CLIs of their devices. Bots lists grains instead of `bot.*`, which would
 * reach governance (`bot.manage`, `bot.manage_unit`). New Work Zone session grains must keep the `work_session.`
 * prefix (the contract test refuses an unclassified Work Zone, Bots or `ai_chat.` grain).
 */
export const MODULE_CATALOG: Record<ModuleId, ModuleDefinition> = {
  work_zone: {
    label: "Work Zone",
    description: "Coding sessions on paired devices",
    entry: "work_session.read",
    patterns: [
      "work_session.*",
      "device.pair",
      "device.use",
      "device.full_access",
      // Phase 07.22 (07.22-01, D-01, ADR-0058): Work Zone off for a unit also stops creating projects there.
      "work_project.create",
    ],
  },
  ai_chats: {
    label: "AI chats",
    description: "Private and shared chats with AI models",
    entry: "ai_chat.read",
    patterns: ["ai_chat.*"],
  },
  // Phase 07.4 (07.4-01): Bots off also hides member connections (`connector.connect`) and keychain use (`vault.use`).
  bots: {
    label: "Bots",
    description: "Team and personal bots: mention, message and create them",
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
      // Phase 07.6 (07.6-01, P-05): automations live under Bots, so Bots off also stops creating them and webhooks.
      "automation.create",
      "automation.webhook",
      // 07.7: the Bots switch also stops consults; ADR-0027 (07.7-02's backfill completes the older Bots-off sets).
      "agent.message",
      // Phase 34 (34-02, D-01): the Bots switch also stops a member's own WhatsApp for their agent.
      "messaging.personal",
    ],
  },
  // Phase 07.2 (07.2-01): every memory grain (read, write, promote); new memory grains keep the `memory.` prefix.
  memory: {
    label: "Memory",
    description: "Memory files that bots and people keep in folders",
    entry: "memory.read",
    patterns: ["memory.*"],
  },
  // Phase 07.8 (07.8-30, D-09, D-12, P-05): on unless a deny row exists, like every module; the organization switch in
  // Settings › Sandbox & Browser (off by default) and the per-bot switches gate them too. New grains keep the prefixes.
  sandbox: {
    label: "Sandbox",
    description: "Bots get their own workspace to keep files and run commands",
    entry: "sandbox.use",
    patterns: ["sandbox.*"],
  },
  browser: {
    label: "Browser",
    description: "Bots open web pages in a real browser that people can watch and sign in to",
    entry: "browser.use",
    patterns: ["browser.*"],
  },
  // Phase 07.13.1.1.5 (D-04): dictation in every composer; the organization's engine (Settings › Dictation) is a
  // second condition the API decides.
  dictation: {
    label: "Dictation",
    description: "Speak instead of typing in every message box",
    entry: "dictation.use",
    patterns: ["dictation.*"],
  },
  // Phase 07.19 (D-25, ADR-0054): HR off hides My HR and the panel; new HR grains keep the `hr.` prefix.
  hr: {
    label: "HR",
    description: "Pay terms, the monthly pay run and payouts",
    entry: "hr.read",
    patterns: ["hr.*"],
  },
  // Phase 07.27 (D-10, D-19): Skills off removes the person's own use and creation of skills; required skills still
  // apply (a rule's delivery is not the person's use). Exact grains, never `skill.*`, which would reach publishing,
  // requiring and governance (`skill.manage` is admin surface).
  skills: {
    label: "Skills",
    description: "Make, share and use skills with agents, AI chats and the Work Zone.",
    entry: "skill.use",
    patterns: ["skill.create", "skill.use"],
  },
  mini_apps: {
    label: "Mini apps",
    description: "Open shared pages and prepare interactive drafts.",
    entry: "mini_app.use",
    patterns: ["mini_app.use", "mini_app.draft"],
  },
};

/** Module-surface grains that are deliberately never module grains (device hygiene, governance, card decisions). */
export const MODULE_EXCLUDED: readonly Permission[] = [
  "device.read",
  "device.update",
  "device.revoke",
  // Phase 07.11: keeping a device's coding CLIs current is device hygiene, available while Work Zone is off.
  "device.maintain",
  // ADR-0203: a terminal also needs `device.use`, which Work Zone off denies: no saved rule needs a new pattern.
  "device.terminal",
  "device.link",
  "bot.manage",
  "bot.manage_unit",
  "agent_card.approve",
  // Explicit consent is additional to bot.read + bot.tool.use or work_session.create + device.use.
  // The module denies already cover those permissions, including previously saved module-off sets.
  "local_folder.use",
  "local_folder.transfer",
];

/** The module an exact catalog pattern belongs to (a rule row's `permission`), or null. */
export function modulePatternOf(pattern: string): ModuleId | null {
  return ModuleId.options.find((m) => MODULE_CATALOG[m].patterns.includes(pattern)) ?? null;
}

// ---------------------------------------------------------------- module-access API (07.3-02 implements, 07.3-04 renders)

/** `on` = no catalog row at the exact scope and subject, `off` = every pattern, `custom` = some. */
export const ModuleState = z.enum(["on", "off", "custom"]);
export type ModuleState = z.infer<typeof ModuleState>;

/** A scope: `scopeUnitId` null = the organization. */
export const ModuleScopeRef = z.object({ scopeUnitId: Id.nullable(), name: z.string() });
export type ModuleScopeRef = z.infer<typeof ModuleScopeRef>;

/** The nearest strict ancestor scope (or the organization) where the module is not `on`. */
export const ModuleInherited = ModuleScopeRef.extend({ state: z.enum(["off", "custom"]) });
export type ModuleInherited = z.infer<typeof ModuleInherited>;

/** `GET /api/v1/module-access`: `unitId` omitted = the organization. */
export const ModuleAccessQuery = z.object({ unitId: Id.optional() });
export type ModuleAccessQuery = z.infer<typeof ModuleAccessQuery>;

export const ModuleSubject = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("everyone") }),
  z.strictObject({ kind: z.literal("user"), userId: Id }),
]);
export type ModuleSubject = z.infer<typeof ModuleSubject>;

/** `PUT /api/v1/module-access`: writes or deletes the exact-scope catalog deny rows of one module and subject. */
export const SetModuleAccessRequest = z.object({
  module: ModuleId,
  scopeUnitId: Id.nullable(),
  subject: ModuleSubject,
  enabled: z.boolean(),
});
export type SetModuleAccessRequest = z.infer<typeof SetModuleAccessRequest>;

export const ModuleAccessModuleState = z.object({
  module: ModuleId,
  state: ModuleState,
  inherited: ModuleInherited.nullable(),
});
export type ModuleAccessModuleState = z.infer<typeof ModuleAccessModuleState>;

export const ModuleAccessPerson = z.object({
  userId: Id,
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  /** The resolver's decision (a lead never targets an admin), never a role check in the client. */
  canEdit: z.boolean(),
  /** The state of this person's rows at this exact scope. */
  modules: z.array(ModuleAccessModuleState),
});
export type ModuleAccessPerson = z.infer<typeof ModuleAccessPerson>;

export const ModuleAccessView = z.object({
  scope: ModuleScopeRef,
  /** `everyone` rows at this exact scope, in catalog order. */
  modules: z.array(ModuleAccessModuleState),
  /** A unit: the active members of its subtree; the organization: every active member. */
  people: z.array(ModuleAccessPerson),
  /** Units strictly inside the scope whose `everyone` rows are not all `on`. */
  overrides: z.array(z.object({ unitId: Id, name: z.string(), modules: z.array(ModuleAccessModuleState) })),
  /** Personas of the scope unit's subtree (0 for the organization): Bots off there silences them for everyone. */
  unitBotCount: z.number().int().nonnegative(),
});
export type ModuleAccessView = z.infer<typeof ModuleAccessView>;
