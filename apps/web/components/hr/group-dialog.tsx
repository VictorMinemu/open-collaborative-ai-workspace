"use client";

import {
  HR_CURRENCIES,
  type HrCurrency,
  type HrGroup,
  type HrGroupCreate,
  type HrGroupPatch,
  type HrLadderLevel,
  type HrPayRoute,
  type HrTimePolicy,
} from "@ocw/contracts";
import { Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { timePolicyLabel } from "@/lib/hr-format";
import { type SaveGroupInput, useSaveHrGroup } from "@/lib/hr-queries";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

/** The contract's ladder cap (D-32). */
export const LADDER_MAX = 10;

const POLICIES: readonly HrTimePolicy[] = ["monitor", "deduct"];
const CURRENCIES = Object.keys(HR_CURRENCIES) as HrCurrency[];

export interface GroupDraft {
  name: string;
  defaultRouteId: string | null;
  timePolicy: HrTimePolicy;
  currency: HrCurrency;
  ladder: HrLadderLevel[];
}

const draftOf = (g: HrGroup | undefined): GroupDraft => ({
  name: g?.name ?? "",
  defaultRouteId: g?.defaultRouteId ?? null,
  timePolicy: g?.timePolicy ?? "monitor",
  currency: g?.currency ?? "EUR",
  ladder: g?.ladder.map((l) => ({ ...l })) ?? [],
});

/** The create body: names trimmed, empty levels dropped. The API checks uniqueness and the cap again. */
export function groupBody(d: GroupDraft): HrGroupCreate {
  return {
    name: d.name.trim(),
    defaultRouteId: d.defaultRouteId,
    timePolicy: d.timePolicy,
    currency: d.currency,
    ladder: d.ladder
      .map((l) => ({ name: l.name.trim(), requiresApproval: l.requiresApproval }))
      .filter((l) => l.name !== ""),
  };
}

/** Only what changed against the stored group. */
export function groupPatch(group: HrGroup, body: HrGroupCreate, archived: boolean): HrGroupPatch | null {
  const out: Record<string, unknown> = {};
  if (body.name !== group.name) out.name = body.name;
  if (body.defaultRouteId !== group.defaultRouteId) out.defaultRouteId = body.defaultRouteId;
  if (body.timePolicy !== group.timePolicy) out.timePolicy = body.timePolicy;
  if (body.currency !== group.currency) out.currency = body.currency;
  if (JSON.stringify(body.ladder) !== JSON.stringify(group.ladder)) out.ladder = body.ladder;
  if (archived !== (group.archivedAt !== null)) out.archived = archived;
  return Object.keys(out).length > 0 ? (out as HrGroupPatch) : null;
}

/**
 * A group's fields (D-04, D-32), testable in node: name, default route (live routes, plus the current one), time
 * policy, currency and the ladder (level names in order, "Needs approval" per level, at most 10).
 */
export function GroupForm({
  group,
  routes,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  group?: HrGroup | undefined;
  routes: readonly HrPayRoute[];
  saving: boolean;
  error: string | null;
  onSubmit: (input: SaveGroupInput | null) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<GroupDraft>(() => draftOf(group));
  const [archived, setArchived] = useState(group?.archivedAt != null);
  const set = (p: Partial<GroupDraft>) => setDraft((d) => ({ ...d, ...p }));
  const setLevel = (i: number, p: Partial<HrLadderLevel>) =>
    setDraft((d) => ({ ...d, ladder: d.ladder.map((l, j) => (j === i ? { ...l, ...p } : l)) }));
  const offered = routes.filter((r) => r.archivedAt === null || r.id === draft.defaultRouteId);

  function submit() {
    const body = groupBody(draft);
    if (!group) return onSubmit({ id: null, body });
    const patch = groupPatch(group, body, archived);
    onSubmit(patch ? { id: group.id, body: patch } : null);
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FormField id="hr-group-name" label="Name">
        <Input
          id="hr-group-name"
          value={draft.name}
          maxLength={80}
          required
          onChange={(e) => set({ name: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField id="hr-group-route" label="Default route" hint="New people in this group are paid this way.">
        <select
          id="hr-group-route"
          value={draft.defaultRouteId ?? ""}
          onChange={(e) => set({ defaultRouteId: e.target.value || null })}
          className={NATIVE_SELECT}
        >
          <option value="">None</option>
          {offered.map((r) => (
            <option key={r.id} value={r.id}>
              {r.archivedAt ? `${r.name} (archived)` : r.name}
            </option>
          ))}
        </select>
      </FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-group-policy" label="Time policy">
          <select
            id="hr-group-policy"
            value={draft.timePolicy}
            onChange={(e) => set({ timePolicy: e.target.value as HrTimePolicy })}
            className={NATIVE_SELECT}
          >
            {POLICIES.map((p) => (
              <option key={p} value={p}>
                {timePolicyLabel(p)}
              </option>
            ))}
          </select>
        </FormField>
        <FormField id="hr-group-currency" label="Currency">
          <select
            id="hr-group-currency"
            value={draft.currency}
            onChange={(e) => set({ currency: e.target.value as HrCurrency })}
            className={NATIVE_SELECT}
          >
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </FormField>
      </div>
      <fieldset className="grid gap-2">
        <legend className="font-medium text-sm">Levels</legend>
        <p className="text-[13px] text-muted-foreground">
          From the first level to the top. A level that needs approval is never applied without a manager.
        </p>
        {draft.ladder.length > 0 ? (
          <ol className="grid gap-2">
            {draft.ladder.map((level, i) => (
              <li
                // Levels have no id; the position is their identity while editing.
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, never reordered
                key={i}
                data-testid="hr-ladder-level"
                className="grid gap-2 rounded-xl border bg-background p-2.5 sm:grid-cols-[1fr_auto_auto] sm:items-center"
              >
                <Input
                  aria-label={`Level ${i + 1} name`}
                  value={level.name}
                  maxLength={40}
                  onChange={(e) => setLevel(i, { name: e.target.value })}
                  className={TOUCH}
                />
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={level.requiresApproval}
                    onChange={(e) => setLevel(i, { requiresApproval: e.target.checked })}
                    className="size-4 shrink-0 accent-primary"
                  />
                  Needs approval
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  className={TOUCH}
                  onClick={() => set({ ladder: draft.ladder.filter((_, j) => j !== i) })}
                >
                  Remove<span className="sr-only"> level {i + 1}</span>
                </Button>
              </li>
            ))}
          </ol>
        ) : null}
        <Button
          type="button"
          variant="outline"
          className={`${TOUCH} justify-self-start`}
          disabled={draft.ladder.length >= LADDER_MAX}
          onClick={() => set({ ladder: [...draft.ladder, { name: "", requiresApproval: false }] })}
        >
          <Plus />
          Add level
        </Button>
      </fieldset>
      {group ? (
        <label htmlFor="hr-archive-group" className="flex cursor-pointer items-start gap-3 text-sm">
          <input
            id="hr-archive-group"
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>
            Archived
            <span className="block text-muted-foreground text-xs">
              People keep it; it is not offered for new people. Nothing is deleted.
            </span>
          </span>
        </label>
      ) : null}
      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {onCancel ? (
          <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          {group ? "Save group" : "Add group"}
        </Button>
      </div>
    </form>
  );
}

/** Add or edit a group in a dialog; the API's refusal stays inline and the dialog stays open. */
export function GroupDialog({
  open,
  onOpenChange,
  group,
  routes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  group: HrGroup | undefined;
  routes: readonly HrPayRoute[];
}) {
  const save = useSaveHrGroup();
  const close = () => {
    save.reset();
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{group ? "Edit group" : "Add group"}</DialogTitle>
          <DialogDescription>
            Groups set the default route, time policy, currency and levels.
          </DialogDescription>
        </DialogHeader>
        <GroupForm
          key={group?.id ?? "new"}
          group={group}
          routes={routes}
          saving={save.isPending}
          error={save.isError ? errorMessage(save.error) : null}
          onCancel={close}
          onSubmit={(input) => {
            if (!input) return close();
            save.mutate(input, {
              onSuccess: () => {
                toast.success(group ? "Group saved" : "Group added");
                close();
              },
            });
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
