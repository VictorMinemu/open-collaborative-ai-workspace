import { isKnownTimeZone, type SettingsChange } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../core";
import { badRequest, forbidden } from "../../lib/errors";
import { loadDictationLanguage, saveDictationLanguage } from "../dictation";
import { setPersonTimeZone } from "../identity";
import { muteKind, noticePreferences, unmuteKind, updateNoticePreferences } from "../notice";
import { loadPrefs, savePrefs } from "../notification";
import { orgResource, type PermissionService, userResource } from "../organization";
import type { SettingsAreaHandler } from "./types";

/** An instant as the person's clock says it, with the zone it is in. */
function localTime(instant: string, timeZone: string | null): string {
  const zone = timeZone && isKnownTimeZone(timeZone) ? timeZone : "UTC";
  const text = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: zone });
  return `${text.format(new Date(instant))} (${zone})`;
}

const onOff = (value: boolean) => (value ? "on" : "off");

/** The person's own settings: always theirs, through the functions of their Settings pages. */
export function mySettings(core: Core, perms: PermissionService): SettingsAreaHandler {
  async function current(tx: Tx, userId: string) {
    const { timeZone, ...summary } = await noticePreferences(tx, userId);
    return {
      notifications: await loadPrefs(tx, userId),
      summary,
      timeZone,
      dictationLanguage: await loadDictationLanguage(tx, userId),
    };
  }

  async function applyOne(tx: Tx, userId: string, change: SettingsChange): Promise<void> {
    const who = { kind: "user", userId } as const;
    switch (change.op) {
      case "me.notifications": {
        const until = change.values.dndUntil;
        // Checked again when it applies: a pause that already ended by then does nothing useful.
        if (until && Date.parse(until) <= Date.now())
          throw badRequest("That time has already passed", "time_in_the_past");
        await savePrefs(tx, core, userId, change.values);
        return;
      }
      case "me.daily_summary":
        await updateNoticePreferences(tx, core, userId, change.values);
        return;
      case "me.notice_kind":
        await (change.values.muted ? muteKind : unmuteKind)(tx, core, userId, change.values.kind);
        return;
      case "me.time_zone":
        if (!isKnownTimeZone(change.values.timeZone))
          throw badRequest("That time zone does not exist", "invalid_time_zone");
        if (!(await perms.decide(tx, who, "account.manage", userResource(userId, userId))).allowed)
          throw forbidden("You can't change your account settings", "not_allowed");
        await setPersonTimeZone(tx, core.audit, {
          userId,
          organizationId: tenantOf(tx).organizationId,
          timeZone: change.values.timeZone,
        });
        return;
      case "me.dictation_language":
        if (!(await perms.decide(tx, who, "dictation.use", orgResource())).allowed)
          throw forbidden("Dictation is off for you", "not_allowed");
        await saveDictationLanguage(tx, change.values.language);
        return;
      default:
        throw badRequest("Not one of your own settings", "not_allowed");
    }
  }

  return {
    async read(tx, userId) {
      return { canChange: true, askInstead: [], current: await current(tx, userId), missing: [] };
    },
    async facts(tx, userId) {
      const { notifications, summary, timeZone, dictationLanguage } = await current(tx, userId);
      return [
        {
          key: "notifications",
          label: "Notifications",
          parts: [
            [
              "Paused until",
              notifications.dndUntil ? localTime(notifications.dndUntil, timeZone) : "",
              notifications.dndUntil,
            ],
            ["Desktop", onOff(notifications.desktopEnabled)],
            ["Browser", onOff(notifications.webEnabled)],
            ["Channels", notifications.defaultLevel],
          ],
        },
        {
          key: "summary",
          label: "Daily summary",
          parts: [
            ["Send it", onOff(summary.digestEnabled)],
            ["At", summary.digestTime],
          ],
        },
        { key: "muted", label: "Muted notices", parts: [], items: summary.mutedKinds },
        { key: "zone", label: "Time zone", parts: [["Yours", timeZone ?? ""]] },
        {
          key: "dictation",
          label: "Dictation language",
          parts: [["Yours", dictationLanguage ?? "the company's"]],
        },
      ];
    },
    async apply(tx, userId, changes) {
      for (const change of changes) await applyOne(tx, userId, change);
    },
  };
}
