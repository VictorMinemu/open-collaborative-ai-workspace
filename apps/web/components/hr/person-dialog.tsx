"use client";

import type { HrGroup, HrPayRoute, HrPersonCreate, HrTermsCreate } from "@ocw/contracts";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAddTerms, useCreatePerson, useHrSettings } from "@/lib/hr-queries";
import { NATIVE_SELECT, TOUCH } from "./hr-section";
import type { PickMember } from "./route-dialog";
import { CheckLine, emptyTermsDraft, type TermsDraft, TermsFields, termsBody } from "./terms-dialog";

export interface PersonDraft {
  displayName: string;
  hasAccount: boolean;
  userId: string | null;
  startDate: string;
  groupIds: string[];
  /** Whether the optional "First pay terms" section is filled in (D-03: terms are optional). */
  addTerms: boolean;
  terms: TermsDraft;
  /** 07.20 (D-22): the person's own zone; null or absent = the organization's HR zone. */
  timeZone?: string | null;
}

export const emptyPersonDraft = (): PersonDraft => ({
  displayName: "",
  hasAccount: false,
  userId: null,
  startDate: "",
  groupIds: [],
  addTerms: false,
  terms: emptyTermsDraft(),
});

export type PersonRequest =
  | { ok: true; person: HrPersonCreate; terms: HrTermsCreate | null }
  | { ok: false; error: string };

/**
 * The two requests Add person makes (D-02, D-03): the person, with or without a workspace account, then optionally the
 * first terms row (its date defaults to the start date). Amounts go through contracts' `parseAmountMinor`.
 */
export function personRequest(d: PersonDraft): PersonRequest {
  const displayName = d.displayName.trim();
  if (displayName === "") return { ok: false, error: "Enter the person's name." };
  if (d.hasAccount && !d.userId) {
    return { ok: false, error: "Pick the member, or untick Has a workspace account." };
  }
  const startDate = d.startDate.trim() || null;
  const person: HrPersonCreate = {
    userId: d.hasAccount ? d.userId : null,
    displayName,
    status: "active",
    startDate,
    endDate: null,
    groupIds: d.groupIds,
    notes: "",
    ...(d.timeZone ? { timeZone: d.timeZone } : {}),
  };
  if (!d.addTerms) return { ok: true, person, terms: null };
  const built = termsBody({ ...d.terms, effectiveFrom: d.terms.effectiveFrom.trim() || (startDate ?? "") });
  return built.ok ? { ok: true, person, terms: built.body } : built;
}

/** Every IANA zone the browser knows (the API checks the zone again). */
export function zoneList(): string[] {
  return typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
}

export const PERSON_ZONE_HINT =
  "Used for the morning check about open days and to place clock entries on the right day.";

/** The Add person fields (testable in node). The API's refusal is shown inline above the one submit. */
export function PersonForm({
  members,
  groups,
  routes,
  orgTimeZone,
  saving,
  error,
  initial,
  onSubmit,
  onCancel,
}: {
  members: readonly PickMember[];
  groups: readonly HrGroup[];
  routes: readonly HrPayRoute[];
  /** The organization's HR zone, named in the default option. */
  orgTimeZone?: string | undefined;
  saving: boolean;
  error: string | null;
  initial?: PersonDraft;
  onSubmit: (request: Extract<PersonRequest, { ok: true }>) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<PersonDraft>(() => initial ?? emptyPersonDraft());
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<PersonDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const setTerms = (p: Partial<TermsDraft>) => set({ terms: { ...draft.terms, ...p } });
  const live = groups.filter((g) => g.archivedAt === null);
  const shown = localError ?? error;
  const zones = useMemo(zoneList, []);

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const built = personRequest(draft);
        if (built.ok) onSubmit(built);
        else setLocalError(built.error);
      }}
    >
      <FormField id="hr-person-name" label="Name">
        <Input
          id="hr-person-name"
          value={draft.displayName}
          maxLength={120}
          required
          autoComplete="off"
          onChange={(e) => set({ displayName: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <CheckLine
        id="hr-person-has-account"
        checked={draft.hasAccount}
        onChange={(hasAccount) => set({ hasAccount, userId: hasAccount ? draft.userId : null })}
      >
        Has a workspace account
        <span className="block text-muted-foreground text-xs">
          Untick for people paid by invoice or in cash who don't use the workspace.
        </span>
      </CheckLine>
      {draft.hasAccount ? (
        <FormField id="hr-person-member" label="Member">
          <select
            id="hr-person-member"
            value={draft.userId ?? ""}
            onChange={(e) => {
              const userId = e.target.value || null;
              const name = members.find((m) => m.userId === userId)?.displayName;
              set({
                userId,
                displayName: draft.displayName.trim() === "" && name ? name : draft.displayName,
              });
            }}
            className={NATIVE_SELECT}
          >
            <option value="">Pick a member</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName}
              </option>
            ))}
          </select>
        </FormField>
      ) : null}
      <FormField id="hr-person-start" label="Start date">
        <Input
          id="hr-person-start"
          type="date"
          value={draft.startDate}
          onChange={(e) => set({ startDate: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField id="hr-person-zone" label="Time zone" hint={PERSON_ZONE_HINT}>
        <select
          id="hr-person-zone"
          value={draft.timeZone ?? ""}
          onChange={(e) => set({ timeZone: e.target.value || null })}
          aria-describedby="hr-person-zone-hint"
          className={NATIVE_SELECT}
        >
          <option value="">
            {orgTimeZone ? `Same as the organization (${orgTimeZone})` : "Same as the organization"}
          </option>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z}
            </option>
          ))}
        </select>
      </FormField>
      <fieldset className="grid gap-1">
        <legend className="mb-1 font-medium text-sm">Groups</legend>
        {live.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No groups yet. Add them in HR › Settings.</p>
        ) : (
          <div className="grid gap-x-4 sm:grid-cols-2">
            {live.map((g) => (
              <CheckLine
                key={g.id}
                id={`hr-person-group-${g.id}`}
                checked={draft.groupIds.includes(g.id)}
                onChange={(on) =>
                  set({
                    groupIds: on ? [...draft.groupIds, g.id] : draft.groupIds.filter((id) => id !== g.id),
                  })
                }
              >
                {g.name}
              </CheckLine>
            ))}
          </div>
        )}
      </fieldset>
      <div className="grid gap-4 rounded-xl border bg-muted/20 p-3 sm:p-4">
        <CheckLine
          id="hr-person-add-terms"
          checked={draft.addTerms}
          onChange={(addTerms) => set({ addTerms })}
        >
          First pay terms
          <span className="block text-muted-foreground text-xs">
            Optional. You can add or change terms later from the person's page.
          </span>
        </CheckLine>
        {draft.addTerms ? (
          <TermsFields draft={draft.terms} routes={routes} full={false} onChange={setTerms} />
        ) : null}
      </div>
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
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
          Add person
        </Button>
      </div>
    </form>
  );
}

/**
 * Add person in a dialog: creates the person, then the first terms when given. If the terms are refused after the
 * person was created, the dialog stays open and a retry only sends the terms (no duplicate person).
 */
export function PersonDialog({
  open,
  onOpenChange,
  members,
  groups,
  routes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: readonly PickMember[];
  groups: readonly HrGroup[];
  routes: readonly HrPayRoute[];
}) {
  const create = useCreatePerson();
  const addTerms = useAddTerms();
  const settings = useHrSettings(open);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    create.reset();
    addTerms.reset();
    setCreatedId(null);
    setError(null);
    onOpenChange(false);
  };

  async function submit(req: Extract<PersonRequest, { ok: true }>) {
    setError(null);
    let personId = createdId;
    try {
      if (!personId) {
        personId = (await create.mutateAsync(req.person)).id;
        setCreatedId(personId);
      }
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    if (req.terms) {
      try {
        await addTerms.mutateAsync({ personId, body: req.terms });
      } catch (err) {
        setError(`${req.person.displayName} was added, but the terms were refused: ${errorMessage(err)}`);
        return;
      }
    }
    toast.success(`${req.person.displayName} added`);
    close();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add person</DialogTitle>
          <DialogDescription>
            Someone the company pays, with or without a workspace account.
          </DialogDescription>
        </DialogHeader>
        <PersonForm
          key={open ? "open" : "closed"}
          members={members}
          groups={groups}
          routes={routes}
          orgTimeZone={settings.data?.timeZone}
          saving={create.isPending || addTerms.isPending}
          error={error}
          onCancel={close}
          onSubmit={(req) => void submit(req)}
        />
      </DialogContent>
    </Dialog>
  );
}
