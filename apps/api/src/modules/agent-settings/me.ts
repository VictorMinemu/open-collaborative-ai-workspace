import { isKnownTimeZone, type SettingsChange } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../core";
import { badRequest, forbidden } from "../../lib/errors";
import type { PulseByChat } from "../background";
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

const PULSE = "pulse";
const SPENDS = "May spend";
const MICROS = 1_000_000;
/** Cents when that is exact, else every decimal: a limit is never shown lower than it is. */
const usd = (micros: number) => (micros / MICROS).toFixed(micros % 10_000 === 0 ? 2 : 6);

/** What the agent reads about Pulse. Only the one that looks at follow-ups has a daily limit. */
function shownPulse(beat: NonNullable<Awaited<ReturnType<PulseByChat["read"]>>>) {
  if (beat.kind === "person") return beat;
  const { dailyMicros, ...rest } = beat;
  return { ...rest, dailyLimitUsd: dailyMicros / MICROS };
}

const onOff = (value: boolean) => (value ? "on" : "off");

/** The person's own settings: always theirs, through the functions of their Settings pages. */
export function mySettings(core: Core, perms: PermissionService, pulse: PulseByChat): SettingsAreaHandler {
  async function current(tx: Tx, userId: string) {
    const { timeZone, ...summary } = await noticePreferences(tx, userId);
    return {
      notifications: await loadPrefs(tx, userId),
      summary,
      timeZone,
      dictationLanguage: await loadDictationLanguage(tx, userId),
    };
  }

  const zoneOf = async (tx: Tx, userId: string) => (await noticePreferences(tx, userId)).timeZone;

  async function applyOne(tx: Tx, userId: string, agentId: string, change: SettingsChange): Promise<void> {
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
      case "me.pulse":
        await pulse.change(tx, agentId, change.values, await zoneOf(tx, userId));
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
    async read(tx, userId, _search, agentId) {
      const now = await current(tx, userId);
      const beat = await pulse.read(tx, agentId, now.timeZone);
      return {
        canChange: true,
        askInstead: [],
        // Off, `when` is what turning it on would do.
        current: { ...now, pulse: beat && shownPulse(beat) },
        missing: [],
      };
    },
    async facts(tx, userId, agentId) {
      const { notifications, summary, timeZone, dictationLanguage } = await current(tx, userId);
      const beat = await pulse.read(tx, agentId, timeZone);
      const spends = beat?.kind === "follow_ups" && beat.enabled ? beat.dailyMicros : 0;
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
        {
          key: PULSE,
          label: "Pulse",
          parts:
            beat?.kind === "person"
              ? [
                  ["Writes to you", beat.enabled ? beat.when : "off"],
                  ["Paused until", beat.pausedUntil ?? ""],
                ]
              : [
                  ["Looks at your follow-ups", (beat?.enabled && beat.when) || "off"],
                  [SPENDS, spends > 0 ? `up to $${usd(spends)} a day` : "nothing", String(spends)],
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
    async apply(tx, userId, changes, agentId) {
      for (const change of changes) await applyOne(tx, userId, agentId, change);
    },
    // ADR-0184: with a daily limit above zero Pulse may spend, so leaving it on is decided on the card.
    decidesPay(_before, after, changes) {
      const spends = after.find((fact) => fact.key === PULSE)?.parts.find(([name]) => name === SPENDS)?.[2];
      return changes.some((c) => c.op === "me.pulse") && !!spends && spends !== "0";
    },
  };
}
