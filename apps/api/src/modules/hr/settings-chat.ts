import {
  HR_PRESET_A,
  HR_PROFILE_PRESET_A,
  type HrAbsencePolicy,
  HrAbsencePolicyPut,
  type HrGroup,
  type HrPayRoute,
  type HrTimeOffChange,
  type SettingsChange,
} from "@ocw/contracts";
import {
  conversations,
  hrAbsencePolicies,
  hrCalendars,
  hrGroups,
  hrHolidays,
  hrPayRoutes,
  hrPeople,
  hrSettings,
  orgMembers,
  type Tx,
} from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Core } from "../../core";
import { badRequest, conflict } from "../../lib/errors";
import {
  distinctNames,
  memberNames,
  namesToAsk,
  type SettingsAreaHandler,
  type SettingsFact,
  type SettingsPart,
} from "../agent-settings";
import { createConversationAccess } from "../chat";
import type { PermissionService } from "../organization";
import { absenceTypes, hrToday, listPolicies, putPolicy } from "./absence-policies";
import { decideHr, listHrManagers, managerOnly, personCaller, withHrLens } from "./access";
import {
  addHolidays,
  createCalendar,
  listCalendars,
  liveDates,
  patchCalendar,
  removeHoliday,
} from "./calendars";
import { createGroup, listGroups, patchGroup } from "./groups";
import { createPayRoute, listPayRoutes, patchPayRoute } from "./pay-routes";
import { readHrSettings, readHrSettingsRow, writeHrSettings } from "./settings";
import { setupHr } from "./setup";
import { createWorkersChannel } from "./workers-channel";

/**
 * ADR-0161: the HR configuration a manager changes by asking their own agent. Every change is the function its HR route
 * calls, under the same decisions (`hr.read`, then `hr.manage` and the HR lens). People, pay, months and who manages HR
 * are not configuration: they stay with the HR agent's confirmed cards and the HR screens.
 */

const MEMBERS_SHOWN = 100;
const CHANNELS_SHOWN = 40;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const hours = (minutes: number) =>
  minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;

/** One policy as named values; `who` is its group, or everyone. */
const policyParts = (who: string, p: HrAbsencePolicy): SettingsPart[] =>
  [
    ["days a year", p.daysPerYearHalves === null ? "not set" : String(p.daysPerYearHalves / 2)],
    ["earned", p.accrual === "monthly" ? "each month" : "all at once"],
    ["carry over", p.carryOverCapHalves === null ? "no limit" : `${p.carryOverCapHalves / 2} days`],
    ["year starts in", MONTHS[p.yearStartMonth - 1] ?? ""],
    ["reduces the month", p.reducesMonthly ? "yes" : "no"],
  ].map(([name = "", value = ""]) => [`${who}, ${name}`, value, undefined, `${p.groupId ?? ""}:${name}`]);

const groupFact = (
  g: HrGroup,
  routes: Map<string, string>,
  calendars: Map<string, string>,
  label: string | undefined,
): SettingsFact => ({
  key: `group:${g.id}`,
  label: `Group: ${label ?? g.name}`,
  parts: [
    ["Name", g.name],
    ["Time", g.timePolicy === "deduct" ? "Deduct missed days" : "Monitor only"],
    ["Currency", g.currency],
    ["Pay route", g.defaultRouteId ? (routes.get(g.defaultRouteId) ?? "") : "", g.defaultRouteId],
    ["Holidays", g.calendarId ? (calendars.get(g.calendarId) ?? "") : "", g.calendarId],
    ["Week", (g.workDays ?? []).map((d) => WEEKDAYS[d - 1]).join(", ")],
    ["Day", g.dailyMinutes === undefined ? "" : hours(g.dailyMinutes)],
    ["Ladder", g.ladder.map((l) => (l.requiresApproval ? `${l.name} (needs approval)` : l.name)).join(", ")],
    ["Archived", g.archivedAt ? "yes" : ""],
  ],
});

const routeFact = (r: HrPayRoute, names: Map<string, string>, label: string | undefined): SettingsFact => ({
  key: `route:${r.id}`,
  label: `Pay route: ${label ?? r.name}`,
  parts: [
    ["Name", r.name],
    ["Kind", { direct: "Direct", via_intermediary: "Through someone", invoice: "Invoice" }[r.kind]],
    ["Payer", r.payerUserId ? (names.get(r.payerUserId) ?? "someone who left") : "", r.payerUserId],
    [
      "Through",
      r.intermediaryUserId ? (names.get(r.intermediaryUserId) ?? "someone who left") : "",
      r.intermediaryUserId,
    ],
    ["Paid in", r.payCurrency],
    ["Funded in", r.fundingCurrency ?? ""],
    ["Exchange rate", r.fxSource ?? ""],
    ["Commission", Number(r.commissionPercent) === 0 ? "" : `${r.commissionPercent} %`],
    [
      "Fixed commission",
      r.commissionFixedMinor === 0
        ? ""
        : `${(r.commissionFixedMinor / 100).toFixed(2)} ${r.fundingCurrency ?? r.payCurrency}`,
    ],
    ["Pay by day", String(r.payByDay)],
    ["Chase on day", r.chaseDay ? String(r.chaseDay) : ""],
    ["Archived", r.archivedAt ? "yes" : ""],
  ],
});

export function hrSettingsArea(core: Core, perms: PermissionService): SettingsAreaHandler {
  const channels = createConversationAccess(core);

  /** As the HR routes: `hr.read` first (the module's deny included), then the lens, which decides `hr.manage`. */
  async function asManager<T>(tx: Tx, userId: string, fn: () => Promise<T>): Promise<T> {
    if (!(await decideHr(tx, perms, userId, "hr.read"))) throw managerOnly();
    return withHrLens(tx, perms, userId, fn);
  }

  const holidaysOf = (tx: Tx) =>
    tx
      .select({
        id: hrHolidays.id,
        calendarId: hrHolidays.calendarId,
        date: hrHolidays.date,
        name: hrHolidays.name,
      })
      .from(hrHolidays)
      .where(isNull(hrHolidays.removedAt))
      .orderBy(asc(hrHolidays.date), asc(hrHolidays.id))
      .limit(10_000);

  /** A channel's name, only when the person reads it (a hidden one is never named on their card). */
  async function channelName(tx: Tx, userId: string, id: string | null): Promise<string> {
    if (!id) return "";
    if (!(await channels.isReadable(tx, userId, id, { kinds: ["channel"] })))
      return "a channel you can't see";
    const [row] = await tx
      .select({ name: conversations.name })
      .from(conversations)
      .where(eq(conversations.id, id));
    return `#${row?.name ?? ""}`;
  }

  async function facts(tx: Tx, userId: string): Promise<SettingsFact[]> {
    const [row, settings, groups, routes, calendars, policies, types, holidays] = [
      await readHrSettingsRow(tx),
      await readHrSettings(tx),
      await listGroups(tx),
      await listPayRoutes(tx),
      await listCalendars(tx),
      await listPolicies(tx),
      await absenceTypes(tx, { archived: true }),
      await holidaysOf(tx),
    ];
    const routeNames = distinctNames(routes);
    const calendarNames = distinctNames(calendars);
    const groupNames = distinctNames(groups);
    const people = await memberNames(
      tx,
      routes.flatMap((r) => [r.payerUserId, r.intermediaryUserId]),
    );
    const out: SettingsFact[] = [];
    if (row) {
      out.push(
        {
          key: "hr",
          label: "Human resources",
          parts: [
            ["HR agent", settings.agentId ? "on" : "", settings.agentId],
            [
              "Managers' channel",
              await channelName(tx, userId, settings.managersConversationId),
              settings.managersConversationId,
            ],
            [
              "Team channel",
              await channelName(tx, userId, settings.workersConversationId ?? null),
              settings.workersConversationId,
            ],
          ],
        },
        {
          key: "schedule",
          label: "Monthly calendar",
          parts: [
            ["Time zone", settings.timeZone],
            ["Calculate on day", String(settings.calcDay)],
            ["at", settings.calcTime],
            ["Chase payments on day", String(settings.chaseDay)],
            ["at (chase)", settings.chaseTime],
            ["Exchange rate alert", `${settings.fxDeviationPercent} %`],
            ["Warn of raises", `${settings.raiseLeadDays} days before`],
          ],
        },
        {
          key: "time",
          label: "Time",
          parts: [
            ["Morning check", settings.timeCheckTime ?? ""],
            ["Breaks", (settings.breakTypes ?? []).join(", ")],
            [
              "Company holidays",
              settings.calendarId ? (calendarNames.get(settings.calendarId) ?? "") : "",
              settings.calendarId,
            ],
            ["Clock counts from", settings.clockFrom ?? ""],
            ["Minimum day", hours(settings.minWorkedMinutes ?? 0)],
            ["Weekly alert", `${settings.weeklyDeviationPercent ?? 0} %`],
            ["Long day", hours(settings.longDayMinutes ?? 0)],
            ["Long break", hours(settings.longBreakMinutes ?? 0)],
          ],
        },
        {
          key: "profile",
          label: "Data asked of each person",
          parts: [],
          items: (settings.profileFields ?? []).map(
            (f) => `${f.label} (${f.kind}, ${f.required ? "required" : "optional"}, saved as ${f.key})`,
          ),
          ordered: true,
        },
      );
    }
    out.push(...groups.map((g) => groupFact(g, routeNames, calendarNames, groupNames.get(g.id))));
    out.push(...routes.map((r) => routeFact(r, people, routeNames.get(r.id))));
    for (const calendar of calendars)
      out.push({
        key: `calendar:${calendar.id}`,
        label: `Holidays: ${calendarNames.get(calendar.id) ?? calendar.name}`,
        parts: [
          ["Name", calendar.name],
          ["Archived", calendar.archivedAt ? "yes" : ""],
        ],
        items: holidays.filter((h) => h.calendarId === calendar.id).map((h) => `${h.date} ${h.name}`),
      });
    for (const type of types) {
      const own = policies.filter((p) => p.typeKey === type.key);
      if (own.length > 0)
        out.push({
          key: `policy:${type.key}`,
          label: `Time off: ${type.label}`,
          parts: own.flatMap((p) =>
            policyParts(p.groupId ? (groupNames.get(p.groupId) ?? "a group") : "Everyone", p),
          ),
        });
    }
    return out;
  }

  async function setTimeOff(tx: Tx, userId: string, change: HrTimeOffChange): Promise<void> {
    const { type, groupId, daysPerYear, carryOverDays, ...rest } = change;
    const current = (await listPolicies(tx)).find((p) => p.typeKey === type && p.groupId === groupId);
    const halves = (value: number | null) => (value === null ? null : value * 2);
    const { id: _id, ...kept } = current ?? { id: null, daysPerYearHalves: null };
    await putPolicy(
      core,
      tx,
      userId,
      HrAbsencePolicyPut.parse({
        ...kept,
        ...rest,
        typeKey: type,
        groupId,
        ...(daysPerYear !== undefined ? { daysPerYearHalves: halves(daysPerYear) } : {}),
        ...(carryOverDays !== undefined ? { carryOverCapHalves: halves(carryOverDays) } : {}),
      }),
    );
  }

  async function applyOne(tx: Tx, userId: string, change: SettingsChange): Promise<void> {
    const caller = personCaller(tx, perms, userId);
    switch (change.op) {
      case "hr.setup":
        await setupHr(core, tx, caller, change.values);
        return;
      case "hr.settings": {
        const channel = change.values.managersConversationId;
        // The route's body comes from a picker of the person's channels; here the id is the model's.
        if (channel && !(await channels.isReadable(tx, userId, channel, { kinds: ["channel"] })))
          throw badRequest("Choose a channel for the HR managers' posts", "not_a_channel");
        await writeHrSettings(core, tx, change.values);
        return;
      }
      case "hr.group.create":
        await createGroup(core, tx, change.values);
        return;
      case "hr.group.update":
        await patchGroup(core, tx, change.id, change.values);
        return;
      case "hr.calendar.create": {
        const { name, holidays, companyDefault } = change.values;
        const calendar = await createCalendar(core, tx, { name });
        if (holidays?.length) await addHolidays(core, tx, userId, calendar.id, holidays);
        if (companyDefault) await writeHrSettings(core, tx, { calendarId: calendar.id });
        return;
      }
      case "hr.calendar.update": {
        const { addHolidays: added, removeHolidayIds, companyDefault, ...patch } = change.values;
        if (patch.name !== undefined || patch.archived !== undefined)
          await patchCalendar(core, tx, change.id, patch);
        for (const id of removeHolidayIds ?? []) await removeHoliday(core, tx, change.id, id);
        if (added?.length) {
          // The paste box skips a day that is already there; said in chat, skipping it would look done.
          const taken = await liveDates(tx, change.id);
          const clash = added.filter((h) => taken.has(h.date)).map((h) => h.date);
          if (clash.length > 0)
            throw conflict(
              `Already in that calendar, remove them first to rename them: ${clash.join(", ")}`,
              "holiday_exists",
            );
          await addHolidays(core, tx, userId, change.id, added);
        }
        if (companyDefault) await writeHrSettings(core, tx, { calendarId: change.id });
        return;
      }
      case "hr.time_off":
        await setTimeOff(tx, userId, change.values);
        return;
      case "hr.pay_route.create":
        await createPayRoute(core, tx, change.values);
        return;
      case "hr.pay_route.update":
        await patchPayRoute(core, tx, change.id, change.values);
        return;
      case "hr.workers_channel":
        await createWorkersChannel(core, tx, caller, change.values.name);
        return;
      default:
        throw badRequest("Not an HR setting", "not_allowed");
    }
  }

  async function readAsManager(tx: Tx, userId: string, search?: string) {
    const named = (name: AnyPgColumn) =>
      search ? sql`strpos(app.unaccent(lower(${name})), app.unaccent(lower(${search}))) > 0` : undefined;
    const row = await readHrSettingsRow(tx);
    const settings = await readHrSettings(tx);
    const groups = await listGroups(tx);
    const payRoutes = await listPayRoutes(tx);
    const calendars = await listCalendars(tx);
    const policies = await listPolicies(tx);
    const types = await absenceTypes(tx);
    const year = (await hrToday(tx)).slice(0, 4);
    const holidays = (await holidaysOf(tx)).filter((h) => h.date >= `${year}-01-01`);
    const [person] = await tx.select({ id: hrPeople.id }).from(hrPeople).limit(1);
    const members = await tx
      .select({ userId: orgMembers.userId, name: orgMembers.displayName })
      .from(orgMembers)
      .where(and(isNull(orgMembers.deactivatedAt), named(orgMembers.displayName)))
      .orderBy(asc(orgMembers.displayName), asc(orgMembers.userId))
      .limit(MEMBERS_SHOWN + 1);
    const publicChannels = await tx
      .select({ id: conversations.id, name: conversations.name })
      .from(conversations)
      .where(
        and(
          eq(conversations.kind, "channel"),
          eq(conversations.visibility, "public"),
          isNull(conversations.archivedAt),
          named(conversations.name),
        ),
      )
      .orderBy(asc(conversations.name))
      .limit(CHANNELS_SHOWN + 1);
    const names = await memberNames(
      tx,
      members.map((m) => m.userId),
    );

    const live = <T extends { archivedAt: string | null }>(list: T[]) => list.filter((x) => !x.archivedAt);
    const missing: string[] = [];
    if (!row)
      missing.push("Human resources is not set up: start with hr.setup (preset A is the usual start).");
    else {
      if (!settings.agentId) missing.push("The HR agent was removed: hr.setup creates it again.");
      if (!policies.some((p) => p.typeKey === "vacation" && p.daysPerYearHalves !== null))
        missing.push("Vacation days a year are not set.");
      if (live(groups).length === 0) missing.push("There are no groups.");
      if (live(payRoutes).length === 0) missing.push("There are no pay routes.");
      for (const c of live(calendars))
        if (!holidays.some((h) => h.calendarId === c.id))
          missing.push(`The holiday calendar ${c.name} has no holidays from ${year}.`.slice(0, 300));
      for (const r of live(payRoutes)) {
        if (!r.payerUserId) missing.push(`The pay route ${r.name} has no payer.`.slice(0, 300));
        if (r.kind === "via_intermediary" && !r.intermediaryUserId)
          missing.push(`The pay route ${r.name} has nobody in the middle.`.slice(0, 300));
      }
      if (!person)
        missing.push("Nobody is in HR yet: the HR agent or HR › People adds people and their pay.");
    }
    return {
      canChange: true,
      askInstead: [],
      missing: missing.slice(0, 20),
      current: {
        setUp: row !== null,
        ...(row ? { settings } : { presetA: { ...HR_PRESET_A, profileFields: HR_PROFILE_PRESET_A } }),
        groups,
        payRoutes,
        calendars: calendars.map((c) => ({
          ...c,
          upcoming: holidays
            .filter((h) => h.calendarId === c.id)
            .slice(0, 40)
            .map(({ id, date, name }) => ({ id, date, name })),
        })),
        timeOffTypes: types.map((t) => ({ type: t.key, label: t.label })),
        timeOff: policies.map((p) => ({
          type: p.typeKey,
          groupId: p.groupId,
          daysPerYear: p.daysPerYearHalves === null ? null : p.daysPerYearHalves / 2,
          carryOverDays: p.carryOverCapHalves === null ? null : p.carryOverCapHalves / 2,
          accrual: p.accrual,
          yearStartMonth: p.yearStartMonth,
          reducesMonthly: p.reducesMonthly,
        })),
        channels: publicChannels.slice(0, CHANNELS_SHOWN),
        members: members
          .slice(0, MEMBERS_SHOWN)
          .map(({ userId: id, name }) => ({ userId: id, name: names.get(id) ?? name })),
        // Never a silent cut: the agent must search before it says that someone is not here.
        ...(publicChannels.length > CHANNELS_SHOWN ? { moreChannels: "read again with search" } : {}),
        ...(members.length > MEMBERS_SHOWN ? { moreMembers: "read again with search" } : {}),
        you: userId,
      },
    };
  }

  return {
    async read(tx, userId, search) {
      // Without the module they see nothing of it, as on its screens.
      if (!(await decideHr(tx, perms, userId, "hr.read")))
        return { canChange: false, askInstead: [], current: {}, missing: [] };
      if (await decideHr(tx, perms, userId, "hr.manage")) {
        const reading = await asManager(tx, userId, () => readAsManager(tx, userId, search));
        // Plain JSON: absent optional fields are dropped, as in any answer.
        return JSON.parse(JSON.stringify(reading)) as typeof reading as Awaited<
          ReturnType<SettingsAreaHandler["read"]>
        >;
      }
      return {
        canChange: false,
        askInstead: await namesToAsk(tx, await listHrManagers(tx, perms)),
        current: { setUp: (await readHrSettingsRow(tx)) !== null },
        missing: [],
      };
    },
    facts: (tx, userId) => asManager(tx, userId, () => facts(tx, userId)),
    async lock(tx) {
      for (const table of [hrSettings, hrGroups, hrPayRoutes, hrCalendars, hrAbsencePolicies])
        await tx.select({ id: table.id }).from(table).orderBy(asc(table.id)).for("update");
    },
    apply: (tx, userId, changes) =>
      asManager(tx, userId, async () => {
        for (const change of changes) await applyOne(tx, userId, change);
      }),
  };
}
