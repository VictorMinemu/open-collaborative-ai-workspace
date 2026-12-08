"use client";

import {
  formatHalves,
  type HrAbsenceAccrual,
  type HrAbsencePolicy,
  type HrAbsencePolicyPut,
  type HrAbsenceType,
  type HrAbsenceTypeCreate,
  type HrGroup,
  isBuiltinAbsenceType,
} from "@ocw/contracts";
import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAbsencePolicies, useAbsenceTypes } from "@/lib/hr-absence-queries";
import { useHrAccess, useHrGroups } from "@/lib/hr-queries";
import { useCreateAbsenceType, usePutAbsencePolicy } from "@/lib/hr-time-settings-queries";
import { cn } from "@/lib/utils";
import { HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import { CheckLine } from "./terms-dialog";

/**
 * 07.20-17 (D-29, D-41, D-44, PD-13, PD-14): time-off types and their policy per group in HR › Settings. One row per
 * live type × (the whole organization, then each live group). A vacation allowance that is not set is a warning that
 * says what people see; nothing is invented (D-41). Days are typed as days (halves allowed) and sent as halves; the
 * browser computes no balance.
 */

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
] as const;

export const NOT_SET_LINE = "— people see 'Not set' and the HR agent asks you";

export interface PolicyDraft {
  days: string;
  accrual: HrAbsenceAccrual;
  carry: string;
  yearStartMonth: number;
  reducesMonthly: boolean;
}

const daysText = (halves: number | null) => (halves === null ? "" : String(halves / 2));

/** A stored policy (or the API's defaults when the row doesn't exist yet) as typed text. */
export function policyDraftOf(p: HrAbsencePolicy | undefined): PolicyDraft {
  return {
    days: daysText(p?.daysPerYearHalves ?? null),
    accrual: p?.accrual ?? "upfront",
    carry: daysText(p?.carryOverCapHalves ?? null),
    yearStartMonth: p?.yearStartMonth ?? 1,
    reducesMonthly: p?.reducesMonthly ?? true,
  };
}

/** Typed days as halves; null for empty, undefined when it isn't whole or half days. */
function halvesOf(text: string): number | null | undefined {
  const t = text.trim().replace(",", ".");
  if (t === "") return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return undefined;
  const halves = Number(t) * 2;
  return Number.isInteger(halves) ? halves : undefined;
}

/** The `PUT /hr/absence-policies` body for a row, or a refusal in words. The API checks the 0-365 bounds. */
export function policyPut(
  typeKey: string,
  groupId: string | null,
  d: PolicyDraft,
): { ok: true; body: HrAbsencePolicyPut } | { ok: false; error: string } {
  const days = halvesOf(d.days);
  if (days === undefined)
    return { ok: false, error: "Days a year must be whole or half days, like 22 or 22.5." };
  const carry = halvesOf(d.carry);
  if (carry === undefined) {
    return { ok: false, error: "Carry over must be whole or half days, like 5, or empty for no limit." };
  }
  return {
    ok: true,
    body: {
      typeKey,
      groupId,
      daysPerYearHalves: days,
      accrual: d.accrual,
      carryOverCapHalves: carry,
      yearStartMonth: d.yearStartMonth,
      reducesMonthly: d.reducesMonthly,
    },
  };
}

/** A set policy in words: "22 days a year · given all at once · carry over up to 5 days · year starts in January". */
function policyText(p: HrAbsencePolicy, type: HrAbsenceType): string {
  const parts = [
    `${formatHalves(p.daysPerYearHalves ?? 0)} a year`,
    p.accrual === "upfront" ? "given all at once" : "given month by month",
    p.carryOverCapHalves === null
      ? "carry over without limit"
      : p.carryOverCapHalves === 0
        ? "nothing carried over"
        : `carry over up to ${formatHalves(p.carryOverCapHalves)}`,
    `year starts in ${MONTHS[p.yearStartMonth - 1] ?? p.yearStartMonth}`,
  ];
  if (type.paid === false)
    parts.push(p.reducesMonthly ? "reduces monthly pay" : "doesn't reduce monthly pay");
  return parts.join(" · ");
}

function paidText(paid: HrAbsenceType["paid"]): string {
  if (paid === "terms") return "Paid when the person's terms pay vacations";
  return paid ? "Paid" : "Unpaid";
}

/** A free key for a new type derived from its label: "Parental leave" → `parental_leave`. */
export function newTypeKey(label: string, taken: readonly string[]): string {
  let base = label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
  if (!/^[a-z]/.test(base)) base = `t_${base}`.slice(0, 28);
  if (base.length < 2) base = `${base}_t`;
  const used = new Set(taken);
  if (!used.has(base) && !isBuiltinAbsenceType(base)) return base;
  for (let n = 2; ; n += 1) {
    const key = `${base}_${n}`;
    if (!used.has(key) && !isBuiltinAbsenceType(key)) return key;
  }
}

type RowRef = { typeKey: string; groupId: string | null };
const same = (a: RowRef | null, b: RowRef) => a?.typeKey === b.typeKey && a.groupId === b.groupId;

function PolicyForm({
  type,
  row,
  policy,
  saving,
  error,
  onSave,
  onCancel,
}: {
  type: HrAbsenceType;
  row: RowRef;
  policy: HrAbsencePolicy | undefined;
  saving: boolean;
  error: string | null;
  onSave: (body: HrAbsencePolicyPut) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<PolicyDraft>(() => policyDraftOf(policy));
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<PolicyDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const shown = localError ?? error;
  const daysHint = "Whole or half days. Empty: Not set.";
  const carryHint = "Unused days that move to the next year. Empty: no limit.";
  return (
    <form
      className="grid gap-4 rounded-xl border bg-background p-3 sm:p-4"
      data-testid="hr-policy-form"
      onSubmit={(e) => {
        e.preventDefault();
        const built = policyPut(row.typeKey, row.groupId, draft);
        if (built.ok) onSave(built.body);
        else setLocalError(built.error);
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-policy-days" label="Days a year" hint={daysHint}>
          <Input
            id="hr-policy-days"
            type="number"
            inputMode="decimal"
            min={0}
            max={365}
            step={0.5}
            value={draft.days}
            onChange={(e) => set({ days: e.target.value })}
            aria-describedby={describedBy("hr-policy-days", undefined, daysHint)}
            className={TOUCH}
          />
        </FormField>
        <FormField id="hr-policy-accrual" label="Given">
          <select
            id="hr-policy-accrual"
            value={draft.accrual}
            onChange={(e) => set({ accrual: e.target.value as HrAbsenceAccrual })}
            className={NATIVE_SELECT}
          >
            <option value="upfront">All at once</option>
            <option value="monthly">Month by month</option>
          </select>
        </FormField>
        <FormField id="hr-policy-carry" label="Carry over up to (days)" hint={carryHint}>
          <Input
            id="hr-policy-carry"
            type="number"
            inputMode="decimal"
            min={0}
            max={365}
            step={0.5}
            value={draft.carry}
            onChange={(e) => set({ carry: e.target.value })}
            aria-describedby={describedBy("hr-policy-carry", undefined, carryHint)}
            className={TOUCH}
          />
        </FormField>
        <FormField id="hr-policy-year-start" label="Year starts in">
          <select
            id="hr-policy-year-start"
            value={draft.yearStartMonth}
            onChange={(e) => set({ yearStartMonth: Number(e.target.value) })}
            className={NATIVE_SELECT}
          >
            {MONTHS.map((m, i) => (
              <option key={m} value={i + 1}>
                {m}
              </option>
            ))}
          </select>
        </FormField>
      </div>
      {type.paid === false ? (
        <CheckLine
          id="hr-policy-reduces"
          checked={draft.reducesMonthly}
          onChange={(reducesMonthly) => set({ reducesMonthly })}
        >
          Reduces monthly pay
          <span className="block text-muted-foreground text-xs">
            For people paid a fixed monthly amount: each approved unpaid day lowers that month's pay.
          </span>
        </CheckLine>
      ) : null}
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" data-testid="hr-policy-save" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          Save policy
        </Button>
      </div>
    </form>
  );
}

export function AbsencePoliciesCardView({
  types,
  groups,
  policies,
  saving,
  error,
  onSave,
  typeSaving,
  typeError,
  onAddType,
  initialEdit = null,
}: {
  types: readonly HrAbsenceType[];
  groups: readonly HrGroup[];
  policies: readonly HrAbsencePolicy[];
  saving: boolean;
  error: string | null;
  onSave: (body: HrAbsencePolicyPut, done: () => void) => void;
  typeSaving: boolean;
  typeError: string | null;
  onAddType: (body: HrAbsenceTypeCreate, done: () => void) => void;
  /** The row open for editing at first (tests; the page starts with none). */
  initialEdit?: RowRef | null;
}) {
  const [editing, setEditing] = useState<RowRef | null>(initialEdit);
  const [label, setLabel] = useState("");
  const [paid, setPaid] = useState(true);
  const liveTypes = types.filter((t) => t.archivedAt === null);
  const scopes = [
    { groupId: null, name: "Whole organization" },
    ...groups
      .filter((g) => g.archivedAt === null)
      .map((g) => ({ groupId: g.id as string | null, name: g.name })),
  ];
  const find = (typeKey: string, groupId: string | null) =>
    policies.find((p) => p.typeKey === typeKey && p.groupId === groupId);

  return (
    <HrSection
      title="Time off"
      description="Each type's allowance for the whole organization and per group. A group without its own follows the organization."
      testId="hr-absence-policies"
    >
      <div className="grid gap-6">
        {liveTypes.map((type) => (
          <section key={type.key} className="grid gap-2" aria-labelledby={`hr-type-${type.key}`}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h3 id={`hr-type-${type.key}`} className="font-medium text-sm">
                {type.label}
              </h3>
              <span className="text-muted-foreground text-xs">{paidText(type.paid)}</span>
            </div>
            <ul className="grid divide-y rounded-xl border">
              {scopes.map((scope) => {
                const row = { typeKey: type.key, groupId: scope.groupId };
                const own = find(type.key, scope.groupId);
                const effective = own ?? (scope.groupId === null ? undefined : find(type.key, null));
                const inherited = scope.groupId !== null && own === undefined;
                const unset = effective === undefined || effective.daysPerYearHalves === null;
                const open = same(editing, row);
                return (
                  <li
                    key={scope.groupId ?? "org"}
                    className="grid gap-2 px-3.5 py-2.5"
                    data-testid="hr-policy-row"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="grid min-w-0 gap-1 text-sm">
                        <span className="font-medium">{scope.name}</span>
                        {inherited ? (
                          <span className="text-muted-foreground text-xs">
                            Same as the whole organization
                          </span>
                        ) : null}
                        {unset ? (
                          type.key === "vacation" ? (
                            <span className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="warning" data-testid="hr-policy-not-set">
                                Not set
                              </Badge>
                              <span className="text-amber-800 text-xs dark:text-amber-300">
                                {NOT_SET_LINE}
                              </span>
                            </span>
                          ) : (
                            <span className="text-muted-foreground text-xs">
                              No yearly allowance: requests are not counted against a balance.
                              {type.paid === false && effective
                                ? effective.reducesMonthly
                                  ? " Reduces monthly pay."
                                  : " Doesn't reduce monthly pay."
                                : null}
                            </span>
                          )
                        ) : effective ? (
                          <span className="text-muted-foreground">{policyText(effective, type)}</span>
                        ) : null}
                      </div>
                      {open ? null : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="shrink-0 max-sm:h-11 max-sm:px-4"
                          onClick={() => setEditing(row)}
                        >
                          <Pencil />
                          {unset && type.key === "vacation" ? "Set" : "Edit"}
                          <span className="sr-only">
                            {" "}
                            {type.label} for {scope.name}
                          </span>
                        </Button>
                      )}
                    </div>
                    {open ? (
                      <PolicyForm
                        type={type}
                        row={row}
                        policy={effective}
                        saving={saving}
                        error={error}
                        onSave={(body) => onSave(body, () => setEditing(null))}
                        onCancel={() => setEditing(null)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}

        <form
          className="grid gap-3 border-t pt-4 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = label.trim();
            if (trimmed === "") return;
            onAddType(
              {
                key: newTypeKey(
                  trimmed,
                  types.map((t) => t.key),
                ),
                label: trimmed,
                paid,
              },
              () => setLabel(""),
            );
          }}
        >
          <FormField id="hr-type-label" label="New type">
            <Input
              id="hr-type-label"
              maxLength={40}
              placeholder="Training"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className={TOUCH}
            />
          </FormField>
          <FormField id="hr-type-paid" label="Paid">
            <select
              id="hr-type-paid"
              value={paid ? "yes" : "no"}
              onChange={(e) => setPaid(e.target.value === "yes")}
              className={NATIVE_SELECT}
            >
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          </FormField>
          <Button
            type="submit"
            variant="outline"
            className={cn(TOUCH, "max-sm:w-full")}
            disabled={typeSaving || label.trim() === ""}
          >
            {typeSaving ? <Spinner /> : <Plus />}
            Add a type
          </Button>
          {typeError ? (
            <p role="alert" className="text-[13px] text-destructive sm:col-span-3">
              {typeError}
            </p>
          ) : null}
        </form>
      </div>
    </HrSection>
  );
}

/** Managers only (D-06): members get nothing; the API refuses their writes anyway. */
export function AbsencePoliciesCard() {
  const access = useHrAccess();
  const ready = (access.data?.manager ?? false) && (access.data?.setUp ?? false);
  const types = useAbsenceTypes(ready);
  const policies = useAbsencePolicies(ready);
  const groups = useHrGroups(ready);
  const put = usePutAbsencePolicy();
  const create = useCreateAbsenceType();

  if (!ready) return null;
  if (types.isPending || policies.isPending || groups.isPending)
    return <Skeleton className="h-64 rounded-2xl" />;
  const failed = types.error ?? policies.error ?? groups.error;
  if (failed) {
    return (
      <HrSection title="Time off" testId="hr-absence-policies">
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(failed)}
        </p>
      </HrSection>
    );
  }
  return (
    <AbsencePoliciesCardView
      types={types.data ?? []}
      groups={groups.data ?? []}
      policies={policies.data ?? []}
      saving={put.isPending}
      error={put.isError ? errorMessage(put.error) : null}
      onSave={(body, done) => {
        put.reset();
        put.mutate(body, {
          onSuccess: () => {
            toast.success("Policy saved");
            done();
          },
        });
      }}
      typeSaving={create.isPending}
      typeError={create.isError ? errorMessage(create.error) : null}
      onAddType={(body, done) => {
        create.reset();
        create.mutate(body, {
          onSuccess: (t) => {
            toast.success(`${t.label} added`);
            done();
          },
        });
      }}
    />
  );
}
