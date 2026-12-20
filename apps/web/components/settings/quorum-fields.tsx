"use client";
import {
  OrgRole,
  type QuorumAmountDescriptor,
  type QuorumGroup,
  type QuorumPolicy,
  type QuorumSelector,
} from "@ocw/contracts";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Person } from "./policy-rule-dialog";

/** Convert displayed hundredths exactly. Never call parseFloat or do money arithmetic in the UI. */
export function decimalToMinor(text: string) {
  if (!/^(?:0|[1-9]\d{0,13})(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const result = Number(`${whole}${fraction.padEnd(2, "0")}`);
  return Number.isSafeInteger(result) ? result : null;
}
function decimal(minor: number) {
  const value = String(minor).padStart(3, "0");
  return `${value.slice(0, -2)}.${value.slice(-2)}`;
}
const initial = (): QuorumGroup => ({ seats: 2, selectors: [] });
type Audience = { people: readonly Person[]; unitId: string | null };
function GroupEditor({
  people,
  unitId,
  groups,
  update,
}: { groups: QuorumGroup[]; update: (g: QuorumGroup[]) => void } & Audience) {
  const id = useId();
  // The input can survive inserting or removing a neighboring group without moving focus to another requirement.
  const [keys, setKeys] = useState(() => groups.map((_, index) => String(index)));
  const options: { label: string; value: QuorumSelector }[] = [
    ...OrgRole.options.map((role) => ({
      label: `Organization role · ${role}`,
      value: { kind: "org_role" as const, role },
    })),
    ...(unitId ? [{ label: "Leads of this unit", value: { kind: "unit_lead" as const, unitId } }] : []),
    ...people.map((p) => ({ label: p.displayName, value: { kind: "user" as const, userId: p.userId } })),
  ];
  return (
    <div className="grid min-w-0 gap-3">
      {groups.map((group, i) => {
        const change = (patch: Partial<QuorumGroup>) =>
          update(groups.map((v, j) => (i === j ? { ...v, ...patch } : v)));
        const users = people.filter((p) =>
          group.selectors.some((s) =>
            s.kind === "user" ? p.userId === s.userId : s.kind === "org_role" && p.role === s.role,
          ),
        );
        return (
          <fieldset key={keys[i]} className="grid min-w-0 gap-2 rounded-lg border p-3">
            <legend className="px-1 font-medium text-xs">Group {i + 1}</legend>
            <label htmlFor={`${id}-${keys[i]}`} className="flex items-center justify-between gap-2">
              Distinct reviewers
              <Input
                id={`${id}-${keys[i]}`}
                className="w-20 max-lg:min-h-11"
                type="number"
                min={1}
                max={100}
                value={group.seats || ""}
                onChange={(e) => change({ seats: Number(e.target.value) })}
              />
            </label>
            <div className="max-h-55 overflow-y-auto md:max-h-48">
              {options.map((option) => {
                const value = JSON.stringify(option.value),
                  selected = group.selectors.some((s) => JSON.stringify(s) === value);
                return (
                  <label
                    className="flex min-h-11 items-center gap-2 break-words text-sm md:min-h-8"
                    key={value}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() =>
                        change({
                          selectors: selected
                            ? group.selectors.filter((s) => JSON.stringify(s) !== value)
                            : [...group.selectors, option.value],
                        })
                      }
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{option.label}</span>
                  </label>
                );
              })}
            </div>
            <p className="text-muted-foreground text-xs">
              {users.length} matching people
              {group.selectors.some((s) => s.kind === "unit_lead") ? " plus eligible unit leads" : ""}.
              Eligibility is checked for each request.
            </p>
            {groups.length > 1 ? (
              <Button
                className="h-auto whitespace-normal py-2 max-lg:min-h-11"
                variant="outline"
                size="sm"
                onClick={() => {
                  setKeys(keys.filter((_, j) => i !== j));
                  update(groups.filter((_, j) => i !== j));
                }}
              >
                Remove group
              </Button>
            ) : null}
          </fieldset>
        );
      })}
      {groups.length < 10 ? (
        <Button
          className="h-auto whitespace-normal py-2 max-lg:min-h-11"
          variant="outline"
          size="sm"
          onClick={() => {
            setKeys([...keys, crypto.randomUUID()]);
            update([...groups, initial()]);
          }}
        >
          Add requirement group
        </Button>
      ) : null}
    </div>
  );
}
function Threshold({ minor, change }: { minor: number; change: (n: number) => void }) {
  const id = useId();
  const [text, setText] = useState(() => decimal(minor));
  return (
    <label htmlFor={id} className="grid gap-1">
      At least (USD)
      <Input
        id={id}
        inputMode="decimal"
        className="min-w-0 max-lg:min-h-11"
        aria-describedby={minor < 0 ? `${id}-error` : undefined}
        value={text}
        aria-invalid={minor < 0}
        onChange={(e) => {
          setText(e.target.value);
          change(decimalToMinor(e.target.value) ?? -1);
        }}
      />
      {minor < 0 ? (
        <span id={`${id}-error`} role="alert">
          Enter a nonnegative amount with up to two decimal places.
        </span>
      ) : null}
    </label>
  );
}
export function QuorumFields({
  value,
  people,
  unitId,
  descriptor,
  onChange,
}: Audience & {
  value: QuorumPolicy | undefined;
  descriptor?: QuorumAmountDescriptor;
  onChange: (value: QuorumPolicy | undefined) => void;
}) {
  // Tiers can only be appended or removed from the end and each threshold holds its own draft.
  const [tierKeys] = useState(() => Array.from({ length: 10 }, (_, n) => String(n)));
  const amount = value?.amount;
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      <label className="flex min-h-11 items-center gap-2 font-medium">
        <input
          type="checkbox"
          checked={!!value}
          onChange={() => onChange(value ? undefined : { version: 1, groups: [initial()] })}
        />
        Require multiple reviewers
      </label>
      {value ? (
        <>
          <p>The person requesting this action cannot approve it. One rejection ends the request.</p>
          <p className="font-medium">Base requirement</p>
          <GroupEditor
            people={people}
            unitId={unitId}
            groups={value.groups}
            update={(groups) => onChange({ ...value, groups })}
          />
          {descriptor ? (
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={!!amount}
                onChange={() =>
                  onChange(
                    amount
                      ? { version: 1, groups: value.groups }
                      : {
                          ...value,
                          amount: {
                            descriptorId: descriptor.id,
                            tiers: [{ atLeastMinor: 100, groups: value.groups }],
                          },
                        },
                  )
                }
              />
              {descriptor.label} · {descriptor.currency} · {descriptor.operation}
            </label>
          ) : null}
          {amount && !descriptor ? (
            <p role="alert">The registered operation changed. Review the policy before saving.</p>
          ) : null}
          {amount && descriptor ? (
            <>
              {amount.tiers.map((tier, i) => {
                const update = (patch: Partial<typeof tier>) =>
                  onChange({
                    ...value,
                    amount: {
                      ...amount,
                      tiers: amount.tiers.map((t, j) => (j === i ? { ...t, ...patch } : t)),
                    },
                  });
                return (
                  <div key={tierKeys[i]} className="grid gap-2">
                    <Threshold
                      minor={tier.atLeastMinor}
                      change={(atLeastMinor) => update({ atLeastMinor })}
                    />
                    {i > 0 && tier.atLeastMinor <= (amount.tiers[i - 1]?.atLeastMinor ?? 0) ? (
                      <span role="alert">Each threshold must increase.</span>
                    ) : null}
                    <GroupEditor
                      people={people}
                      unitId={unitId}
                      groups={tier.groups}
                      update={(groups) => update({ groups })}
                    />
                  </div>
                );
              })}
              {amount.tiers.length < 10 ? (
                <Button
                  className="h-auto whitespace-normal py-2 max-lg:min-h-11"
                  variant="outline"
                  onClick={() =>
                    onChange({
                      ...value,
                      amount: {
                        ...amount,
                        tiers: [...amount.tiers, { atLeastMinor: 0, groups: value.groups }],
                      },
                    })
                  }
                >
                  Add threshold
                </Button>
              ) : null}
              {amount.tiers.length > 1 ? (
                <Button
                  className="h-auto whitespace-normal py-2 max-lg:min-h-11"
                  variant="ghost"
                  onClick={() =>
                    onChange({ ...value, amount: { ...amount, tiers: amount.tiers.slice(0, -1) } })
                  }
                >
                  Remove last threshold
                </Button>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
