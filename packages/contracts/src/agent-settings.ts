import { z } from "zod";
import { FollowUpTerms, PulseSettings } from "./background";
import { Id } from "./common";
import { UpdateMyDictationPreferencesRequest } from "./dictation";
import {
  HrAbsenceAccrual,
  HrAbsenceTypeKey,
  HrCalendarCreate,
  HrGroupCreate,
  HrGroupPatch,
  HrHolidayCreate,
  HrPayRouteCreate,
  HrPayRoutePatch,
  HrSettingsPatch,
  HrSetupRequest,
  HrWorkersChannelCreate,
} from "./hr/index";
import { TimeZoneUpdate } from "./identity";
import { MUTABLE_NOTICE_KINDS, MutableNoticeKind, NoticePreferencesUpdate } from "./notices";
import { NotificationPrefs } from "./notifications";
import { PulsePlan } from "./pulse";
import { WorkZonePolicy } from "./work-zone-policy";

/**
 * ADR-0161: settings a person changes by asking their own agent (`ocw_settings`). A CLOSED list: every operation below
 * names one change a settings screen already offers, with its own strict shape, and is applied by the function that
 * screen's route calls, as the person who asked. There is no operation that takes a route, a table or a free field
 * name. Access, credentials and secrets are never here.
 */
export const SETTINGS_AREAS = ["hr", "me", "company", "follow_ups"] as const;
export const SettingsArea = z.enum(SETTINGS_AREAS);
export type SettingsArea = z.infer<typeof SettingsArea>;

const nonEmpty = (value: object) => Object.values(value).some((v) => v !== undefined);
const NON_EMPTY = { message: "change at least one field" };
const Days = z.number().min(0).max(365).multipleOf(0.5);
const Holidays = z
  .array(HrHolidayCreate)
  .max(100)
  .refine((list) => new Set(list.map((h) => h.date)).size === list.length, {
    message: "each date appears once",
  });

/** Days, not the half days the table stores, so an allowance reads as the person says it. */
export const HrTimeOffChange = z
  .strictObject({
    type: HrAbsenceTypeKey.default("vacation"),
    groupId: Id.nullable().default(null),
    daysPerYear: Days.nullable().optional(),
    accrual: HrAbsenceAccrual.optional(),
    carryOverDays: Days.nullable().optional(),
    yearStartMonth: z.number().int().min(1).max(12).optional(),
    reducesMonthly: z.boolean().optional(),
  })
  .refine(({ type: _type, groupId: _groupId, ...rest }) => nonEmpty(rest), NON_EMPTY);
export type HrTimeOffChange = z.infer<typeof HrTimeOffChange>;

export const HrCalendarChange = z
  .strictObject({
    name: HrCalendarCreate.shape.name.optional(),
    archived: z.boolean().optional(),
    addHolidays: Holidays.optional(),
    removeHolidayIds: z.array(Id).max(100).optional(),
    /** The calendar of everyone whose group has none. */
    companyDefault: z.literal(true).optional(),
  })
  .refine(nonEmpty, NON_EMPTY);
export type HrCalendarChange = z.infer<typeof HrCalendarChange>;

const { sessionNamingRule, completedArchiveDays } = WorkZonePolicy.shape;
/** The two Work Zone policy fields that restrict nothing. The rest of that policy stays on its screen. */
export const SessionDefaults = z
  .strictObject({ sessionNamingRule, completedArchiveDays })
  .partial()
  .refine(nonEmpty, NON_EMPTY);
export type SessionDefaults = z.infer<typeof SessionDefaults>;

const { days, start, end, intervalMinutes, timeZone } = PulseSettings.shape;
/**
 * ADR-0184: Pulse without its daily limit. What it may spend is decided on its screen only. ADR-0198: where the person
 * has the Pulse that writes to them, `messagesPerDay` applies and `intervalMinutes` does not.
 */
export const PulseChange = z
  .strictObject({
    enabled: z.boolean(),
    days,
    start,
    end,
    intervalMinutes,
    messagesPerDay: PulsePlan.shape.messagesPerDay,
    timeZone,
  })
  .partial()
  .refine(nonEmpty, NON_EMPTY)
  .refine(({ enabled, ...rest }) => enabled !== false || !nonEmpty(rest), {
    path: ["enabled"],
    message: "turning it off takes nothing else",
  });
export type PulseChange = z.infer<typeof PulseChange>;

const { objective, reminderDays } = FollowUpTerms.shape;
const followUp = { what: objective, date: z.iso.date(), remindEveryDays: reminderDays };
/**
 * ADR-0184: a follow-up by its day. Following a card or a feed, a check by a model and closing on its own are decided on
 * its page, so none of them is a field here.
 */
export const FollowUpStart = z.strictObject({
  ...followUp,
  remindEveryDays: reminderDays.optional(),
  timeZone: timeZone.optional(),
});
export type FollowUpStart = z.infer<typeof FollowUpStart>;
export const FollowUpChange = z.strictObject(followUp).partial().refine(nonEmpty, NON_EMPTY);
export type FollowUpChange = z.infer<typeof FollowUpChange>;

interface OperationSpec {
  area: SettingsArea;
  /** Whether the change names an existing record by the stable id a read returned. */
  target: boolean;
  values: z.ZodType;
  /** What a read tells the agent about `values` (the tool schema stays small). */
  help: string;
}

const GROUP_HELP =
  "name, timePolicy (monitor | deduct), currency (EUR, USD…), defaultRouteId, calendarId, workDays (1 = Monday … 7), dailyMinutes, ladder [{name, requiresApproval}]";
const ROUTE_HELP =
  "name, payerUserId, intermediaryUserId, payCurrency, fundingCurrency, fxSource (airwallex | ecb | manual), commissionPercent (text, 0.5), commissionFixedMinor, payByDay (1-28), chaseDay";

const OPERATIONS = {
  "hr.setup": {
    area: "hr",
    target: false,
    values: HrSetupRequest,
    help: 'Turns HR on and creates its HR agent. preset "A" also adds a starting structure (see the preset in this read).',
  },
  "hr.settings": {
    area: "hr",
    target: false,
    values: HrSettingsPatch,
    help: "timeZone (IANA), calcDay (1-28), calcTime, chaseDay, chaseTime, timeCheckTime (HH:MM), fxDeviationPercent (text), managersConversationId, workersConversationId, calendarId, clockFrom (YYYY-MM-DD), breakTypes [text], minWorkedMinutes, weeklyDeviationPercent, longDayMinutes, longBreakMinutes, raiseLeadDays, profileFields [{key, label, kind, required}] (the whole list)",
  },
  "hr.group.create": { area: "hr", target: false, values: HrGroupCreate, help: GROUP_HELP },
  "hr.group.update": {
    area: "hr",
    target: true,
    values: HrGroupPatch,
    help: `${GROUP_HELP}, archived; only what changes`,
  },
  "hr.calendar.create": {
    area: "hr",
    target: false,
    values: z.strictObject({
      name: HrCalendarCreate.shape.name,
      holidays: Holidays.optional(),
      companyDefault: z.literal(true).optional(),
    }),
    help: "name, holidays [{date YYYY-MM-DD, name}], companyDefault true to use it for everyone whose group has none",
  },
  "hr.calendar.update": {
    area: "hr",
    target: true,
    values: HrCalendarChange,
    help: "name, archived, addHolidays [{date, name}], removeHolidayIds, companyDefault true",
  },
  "hr.time_off": {
    area: "hr",
    target: false,
    values: HrTimeOffChange,
    help: "type (vacation, sick, personal, unpaid or your own), groupId (leave out for the whole company), daysPerYear, accrual (upfront | monthly), carryOverDays, yearStartMonth (1-12), reducesMonthly",
  },
  "hr.pay_route.create": {
    area: "hr",
    target: false,
    values: HrPayRouteCreate,
    help: `kind (direct | via_intermediary | invoice), ${ROUTE_HELP}`,
  },
  "hr.pay_route.update": {
    area: "hr",
    target: true,
    values: HrPayRoutePatch,
    help: `${ROUTE_HELP}, archived; only what changes`,
  },
  "hr.workers_channel": {
    area: "hr",
    target: false,
    values: HrWorkersChannelCreate,
    help: "name: creates a public channel with the HR agent in it, used to ask whether someone is around",
  },
  "me.notifications": {
    area: "me",
    target: false,
    values: z.strictObject(NotificationPrefs.shape).partial().refine(nonEmpty, NON_EMPTY),
    help: "dndUntil (an instant with its offset, or null to end it; it also silences approval alerts), desktopEnabled, webEnabled, defaultLevel (all | mentions | nothing)",
  },
  "me.daily_summary": {
    area: "me",
    target: false,
    values: NoticePreferencesUpdate,
    help: "The daily summary of notices: digestEnabled, digestTime (HH:MM). The digest with sections is a different one, on its own page.",
  },
  "me.notice_kind": {
    area: "me",
    target: false,
    values: z.strictObject({ kind: MutableNoticeKind, muted: z.boolean() }),
    help: `kind (${MUTABLE_NOTICE_KINDS.join(" | ")}), muted`,
  },
  "me.pulse": {
    area: "me",
    target: false,
    values: PulseChange,
    help: "enabled (true turns it on with the hours in this read, false stops it), and only what they want different: days [0-6, 0 = Sunday], start, end (HH:MM), timeZone (IANA). With kind person in this read: messagesPerDay (1-10), and it chooses its own moments. With kind follow_ups: intervalMinutes (5-1440; 1440 looks once a day, at start); its spending limit is changed on its page only.",
  },
  "me.time_zone": {
    area: "me",
    target: false,
    values: TimeZoneUpdate,
    help: "timeZone (IANA). Reminders and summaries follow it.",
  },
  "me.dictation_language": {
    area: "me",
    target: false,
    values: UpdateMyDictationPreferencesRequest,
    help: "language (es, en, auto…), or null for the company's",
  },
  "follow_ups.create": {
    area: "follow_ups",
    target: false,
    values: FollowUpStart,
    help: "what (one short line, without links: what they wait for, in their language), date (YYYY-MM-DD, tomorrow or later: the day it comes back to them), remindEveryDays (1-365; also before that day; leave out for one notice), timeZone (IANA, only when theirs is not known)",
  },
  "follow_ups.change": {
    area: "follow_ups",
    target: true,
    values: FollowUpChange,
    help: "what, date (puts it off or brings it forward; a paused one starts again), remindEveryDays (null for no reminders); only what changes",
  },
  "follow_ups.finish": {
    area: "follow_ups",
    target: true,
    values: z.strictObject({}),
    help: "No values. They say it is done or no longer matters: it leaves the list and tells them nothing more.",
  },
  "company.ai_chat_web": {
    area: "company",
    target: false,
    values: z.strictObject({ webEnabled: z.boolean() }),
    help: "webEnabled: web search in everyone's AI chats",
  },
  "company.work_zone_sessions": {
    area: "company",
    target: false,
    values: SessionDefaults,
    help: "sessionNamingRule (text, or null), completedArchiveDays (days before a completed session is archived, or null)",
  },
} as const satisfies Record<string, OperationSpec>;

export type SettingsOperation = keyof typeof OPERATIONS;
export const SETTINGS_OPERATIONS = Object.keys(OPERATIONS) as [SettingsOperation, ...SettingsOperation[]];
export const SettingsOperation = z.enum(SETTINGS_OPERATIONS);
export const settingsOperation = (op: SettingsOperation): OperationSpec => OPERATIONS[op];

/** One change as its operation's own shape reads it. */
export type SettingsChange = {
  [Op in SettingsOperation]: {
    op: Op;
    id: (typeof OPERATIONS)[Op]["target"] extends true ? string : null;
    values: z.infer<(typeof OPERATIONS)[Op]["values"]>;
  };
}[SettingsOperation];

export const SETTINGS_CHANGES_MAX = 10;
/** Proposals one person's agent may post in a day (UTC). */
export const SETTINGS_PROPOSALS_PER_DAY = 60;
/** The stored proposal, as text. */
export const SETTINGS_PAYLOAD_MAX = 48 * 1024;

/** A change as the model writes it; `readSettingsChange` holds it to its operation. */
export const SettingsChangeInput = z.strictObject({
  op: SettingsOperation,
  id: Id.optional(),
  values: z.record(z.string().max(60), z.json()).default({}),
});
export type SettingsChangeInput = z.infer<typeof SettingsChangeInput>;

/** The change, or the names of the fields that are wrong (never their values). */
export function readSettingsChange(
  input: SettingsChangeInput,
): { ok: true; change: SettingsChange } | { ok: false; fields: string[] } {
  const spec = settingsOperation(input.op);
  if (spec.target !== (input.id !== undefined)) return { ok: false, fields: ["id"] };
  const values = spec.values.safeParse(input.values);
  if (!values.success) {
    const fields = values.error.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys" ? issue.keys : [issue.path.join(".") || "values"],
    );
    return { ok: false, fields: [...new Set(fields.map((f) => f.slice(0, 60)))].slice(0, 5) };
  }
  return { ok: true, change: { op: input.op, id: input.id ?? null, values: values.data } as SettingsChange };
}

/** Part of a name, to find a person or a channel a read cut off. */
const SettingsSearch = z.string().trim().min(1).max(80);
const turn = { eventId: Id, agentId: Id };
/** `POST /agent-channel/v1/settings` (`ocw_settings`): on the owner's own private turn with their personal agent only. */
export const AgentChannelSettings = z.discriminatedUnion("action", [
  z.strictObject({
    ...turn,
    action: z.literal("read"),
    area: SettingsArea,
    search: SettingsSearch.optional(),
  }),
  z.strictObject({
    ...turn,
    action: z.literal("change"),
    changes: z
      .array(SettingsChangeInput)
      .min(1)
      .max(SETTINGS_CHANGES_MAX)
      .refine((list) => new Set(list.map((c) => settingsOperation(c.op).area)).size === 1, {
        message: "one area at a time",
      }),
  }),
]);
export type AgentChannelSettings = z.infer<typeof AgentChannelSettings>;

export const SettingsReading = z.strictObject({
  area: SettingsArea,
  /** What the person may do here now; every change is decided again. */
  canChange: z.boolean(),
  /** Who can, by name, when the person can't. */
  askInstead: z.array(z.string().min(1).max(200)).max(5),
  current: z.record(z.string(), z.json()),
  /** What is still missing for the area to work, in plain words. */
  missing: z.array(z.string().min(1).max(300)).max(20),
  operations: z
    .array(z.strictObject({ op: SettingsOperation, needsId: z.boolean(), values: z.string().max(1000) }))
    .max(20),
});
export type SettingsReading = z.infer<typeof SettingsReading>;

export const AgentChannelSettingsResponse = z.union([
  z.strictObject({ ok: z.literal(true), action: z.literal("read"), settings: SettingsReading }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("change"),
    /** `applied`: the person's own words allowed it (ADR-0150), and its receipt is in the chat. */
    status: z.enum(["proposed", "applied"]),
    approvalId: Id,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string().min(1).max(64),
    sentence: z.string().min(1).max(500),
  }),
]);
export type AgentChannelSettingsResponse = z.infer<typeof AgentChannelSettingsResponse>;
