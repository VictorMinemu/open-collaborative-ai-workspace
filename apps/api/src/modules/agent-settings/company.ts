import type { Permission, SettingsChange } from "@ocw/contracts";
import { aiChatPolicies, type Tx, tenantOf, workZonePolicies } from "@ocw/db";
import type { Core } from "../../core";
import { badRequest, forbidden } from "../../lib/errors";
import type { Said } from "../approval";
import { changeAiChatPolicy, loadAiChatPolicy } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { changeSessionDefaults, loadWorkZonePolicy } from "../work-session";
import { saidNumber, saidText } from "./said";
import { namesToAsk, type SettingsAreaHandler } from "./types";

const GRAIN = {
  "company.ai_chat_web": "provider.manage",
  "company.work_zone_sessions": "work_zone.manage",
} as const satisfies Partial<Record<SettingsChange["op"], Permission>>;

/** Company settings that grant nobody anything. Models, keys, permissions and people stay on their screens. */
export function companySettings(core: Core, perms: PermissionService): SettingsAreaHandler {
  const may = async (tx: Tx, userId: string, grain: Permission) =>
    (await perms.decide(tx, { kind: "user", userId }, grain, orgResource())).allowed;

  async function current(tx: Tx) {
    const { webEnabled } = await loadAiChatPolicy(tx);
    const { sessionNamingRule = null, completedArchiveDays = null } = await loadWorkZonePolicy(tx);
    return { webEnabled, sessionNamingRule, completedArchiveDays };
  }

  async function applyOne(tx: Tx, userId: string, change: SettingsChange): Promise<void> {
    if (change.op !== "company.ai_chat_web" && change.op !== "company.work_zone_sessions")
      throw badRequest("Not a company setting", "not_allowed");
    if (!(await may(tx, userId, GRAIN[change.op])))
      throw forbidden("Only administrators can change this", "not_allowed");
    const actor = { userId, sessionId: tenantOf(tx).sessionId ?? null };
    if (change.op === "company.ai_chat_web") await changeAiChatPolicy(tx, core, change.values, actor);
    else await changeSessionDefaults(tx, core, change.values, userId);
  }

  return {
    async read(tx, userId) {
      const allowed: boolean[] = [];
      for (const grain of Object.values(GRAIN)) allowed.push(await may(tx, userId, grain));
      if (allowed.some(Boolean))
        return { canChange: true, askInstead: [], current: await current(tx), missing: [] };
      const admins = await perms.usersAllowed(tx, {
        candidates: "members",
        permission: "provider.manage",
        resourceFor: () => orgResource(),
      });
      return { canChange: false, askInstead: await namesToAsk(tx, admins), current: {}, missing: [] };
    },
    async facts(tx) {
      const now = await current(tx);
      return [
        {
          key: "web",
          label: "Web search in AI chats",
          parts: [["For everyone", now.webEnabled ? "on" : "off"]],
        },
        {
          key: "sessions",
          label: "Work Zone sessions",
          parts: [
            ["Naming rule", now.sessionNamingRule ?? ""],
            [
              "Archive when completed",
              now.completedArchiveDays === null ? "never" : `after ${now.completedArchiveDays} days`,
            ],
          ],
        },
      ];
    },
    async lock(tx) {
      await tx.select().from(aiChatPolicies).for("update");
      await tx.select().from(workZonePolicies).for("update");
    },
    async said(_tx, _userId, changes) {
      return changes.flatMap(
        (change): Said =>
          change.op === "company.work_zone_sessions"
            ? [
                ...saidText(change.values.sessionNamingRule ?? null),
                ...saidNumber(change.values.completedArchiveDays ?? null),
              ]
            : [],
      );
    },
    async apply(tx, userId, changes) {
      for (const change of changes) await applyOne(tx, userId, change);
    },
  };
}
