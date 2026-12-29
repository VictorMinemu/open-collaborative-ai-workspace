"use client";
import {
  MessagingAllowance,
  MessagingProfiles,
  type MessagingScope,
  type MessagingWindow,
} from "@ocw/contracts";
import { CalendarClock, Clock3, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { dateTimeText, wallTimeText } from "@/lib/clock";
import type { EditorProps } from "./accounts";
import {
  accountPath,
  actionClass,
  bodyClass,
  Failure,
  fieldClass,
  Loading,
  note,
  rowClass,
  useAction,
  usePrivateQuery,
} from "./private";

const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const order = [1, 2, 3, 4, 5, 6, 0];
export function micros(value: string): number | null {
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const n = Number(whole) * 1000000 + Number(fraction.padEnd(6, "0"));
  return n > 0 && n <= 1_000_000_000_000 ? n : null;
}
export function eur(value: number) {
  return `${Math.floor(value / 1000000)}.${String(value % 1000000)
    .padStart(6, "0")
    .replace(/0{1,4}$/, "")
    .padEnd(2, "0")}`;
}
export function windowLabel(w: MessagingWindow) {
  return `${days[w.day]} ${wallTimeText(w.start)}–${wallTimeText(w.end)}${w.start > w.end ? " overnight" : ""}`;
}
export function ScheduleLimits({
  scope,
  windows,
  setWindows,
}: {
  scope?: MessagingScope;
  windows: MessagingWindow[];
  setWindows: (values: MessagingWindow[]) => void;
}) {
  const at = (day: number) => windows.find((w) => w.day === day);
  const update = (day: number, patch: Partial<MessagingWindow> | null) => {
    const rest = windows.filter((w) => w.day !== day);
    setWindows(patch ? [...rest, { day, start: "09:00", end: "17:00", ...at(day), ...patch }] : rest);
  };
  return (
    <>
      <fieldset className={bodyClass}>
        <legend className="mb-3 font-semibold text-base">Reply hours</legend>
        <label htmlFor="public-zone" className={fieldClass}>
          IANA time zone
          <Input
            id="public-zone"
            className="min-h-11"
            name="zone"
            autoComplete="off"
            required
            placeholder="Europe/Madrid"
            defaultValue={scope?.zone}
          />
        </label>
        <p className={note}>
          Use local time. An earlier end time means the next day. Outside these hours a person can still
          reply.
        </p>
        {order.map((day) => {
          const w = at(day);
          return (
            <div key={day} className="flex flex-wrap items-center gap-2 border-b pb-2">
              <label className="flex min-h-11 min-w-32 flex-1 items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4"
                  checked={!!w}
                  onChange={(e) => update(day, e.target.checked ? {} : null)}
                />
                {days[day]}
              </label>
              {w && (
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Input
                    type="time"
                    required
                    className="min-h-11 w-32 max-w-full"
                    aria-label={`${days[day]} start`}
                    value={w.start}
                    onChange={(e) => update(day, { start: e.target.value })}
                  />
                  <span aria-hidden>–</span>
                  <Input
                    type="time"
                    required
                    className="min-h-11 w-32 max-w-full"
                    aria-label={`${days[day]} end`}
                    value={w.end === "24:00" ? "00:00" : w.end}
                    onChange={(e) => update(day, { end: e.target.value })}
                  />
                  {w.start > w.end && <span className="text-muted-foreground text-xs">Overnight</span>}
                </div>
              )}
            </div>
          );
        })}
      </fieldset>
      <fieldset className={bodyClass}>
        <legend className="mb-3 font-semibold text-base">Daily limits</legend>
        <p className={note}>
          The account resets at local midnight. The bot’s separate allowance resets at midnight UTC. All
          profiles on this account share the account limits and time zone.
        </p>
        {(["contact", "account"] as const).map((kind) => (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2" key={kind}>
            <label htmlFor={`${kind}-limit`} className={fieldClass}>
              Replies per {kind}
              <Input
                id={`${kind}-limit`}
                className="min-h-11"
                name={`${kind}Limit`}
                type="number"
                inputMode="numeric"
                min="1"
                max="100000"
                step="1"
                required
                defaultValue={scope?.[`${kind}Limit`]}
              />
            </label>
            <label htmlFor={`${kind}-amount`} className={fieldClass}>
              EUR per {kind}
              <Input
                id={`${kind}-amount`}
                className="min-h-11"
                name={`${kind}MicroEur`}
                type="text"
                inputMode="decimal"
                placeholder="0.50"
                required
                defaultValue={scope ? eur(scope[`${kind}MicroEur`]) : undefined}
              />
            </label>
          </div>
        ))}
      </fieldset>
    </>
  );
}
export function Allowance({ data }: { data: MessagingAllowance }) {
  if (!data.available)
    return (
      <p className={rowClass}>
        <TriangleAlert size={16} aria-hidden />
        No verified price. Check the approved profile, model and tariff.
      </p>
    );
  return (
    <div className={bodyClass}>
      <p className={rowClass}>
        <ShieldCheck size={16} aria-hidden />
        Verified tariff {data.tariffRevision} · {data.providerRevision}
      </p>
      <p className={rowClass}>
        <Clock3 size={16} aria-hidden />
        {data.open ? "Open now" : "Closed"} · {data.zone} · {data.day}
      </p>
      {!data.open && data.next && (
        <p>
          Next opening{" "}
          {dateTimeText(new Date(data.next), undefined, {
            timeZone: data.zone,
            dateStyle: "medium",
            timeStyle: "short",
          })}{" "}
          ({data.zone})
        </p>
      )}
      <dl className="grid gap-2 border-y py-3 tabular-nums">
        {(
          [
            ["Spent", data.spent],
            ["Held", data.held],
            ["Remaining", data.remaining],
          ] as const
        ).map(([label, amount]) => (
          <div key={label} className="flex flex-wrap justify-between gap-2">
            <dt>{label}</dt>
            <dd>€{eur(amount)}</dd>
          </div>
        ))}
        <div className="flex flex-wrap justify-between gap-2">
          <dt>Replies</dt>
          <dd>
            {data.admitted} admitted · {data.remainingCount} remaining
          </dd>
        </div>
      </dl>
      {(!data.remaining || !data.remainingCount) && (
        <p className={rowClass}>
          <TriangleAlert size={16} aria-hidden />
          Budget exhausted
        </p>
      )}
      <p className={note}>
        Account totals reset at local midnight. The bot resets at midnight UTC. An unknown charge stays held
        until reviewed.
      </p>
    </div>
  );
}
export function AutomaticReplies({ account, refresh }: EditorProps) {
  const { data, issue, reload } = usePrivateQuery(
    `${accountPath(account.id)}/allowance`,
    MessagingAllowance,
    15000,
    account.revision,
  );
  const action = useAction();
  return (
    <div className={bodyClass}>
      <h3 className={rowClass}>
        <CalendarClock size={16} aria-hidden />
        <span className="font-semibold text-base">Automatic replies</span>
      </h3>
      {issue ? (
        <Failure issue={issue} retry={reload} />
      ) : data ? (
        <Allowance data={data} />
      ) : (
        <Loading label="Checking price and limits…" />
      )}
      {action.issue && <Failure issue={action.issue} retry={refresh} />}
      {account.automatic || data?.canEnable ? (
        <Button
          className={actionClass}
          variant={account.automatic ? "outline" : "default"}
          disabled={action.busy}
          onClick={() =>
            void action.run(
              (signal) =>
                api.patch(`${accountPath(account.id)}/automatic`, {
                  schema: MessagingProfiles,
                  signal,
                  body: { expectedRevision: account.revision, automatic: !account.automatic },
                }),
              refresh,
            )
          }
        >
          {account.automatic ? "Pause automatic replies" : "Enable automatic replies"}
        </Button>
      ) : (
        <p className={note}>Paused. Connect this account and check approvals, hours and current prices.</p>
      )}
    </div>
  );
}
