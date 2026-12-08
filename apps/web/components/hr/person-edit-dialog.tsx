"use client";

import type { HrGroup, HrPerson, HrPersonPatch, HrPersonStatus } from "@ocw/contracts";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { personStatusLabel } from "@/lib/hr-people";
import { useHrPeople, useHrSettings, usePatchPerson, useSetPersonGroups } from "@/lib/hr-queries";
import { NATIVE_SELECT, TOUCH } from "./hr-section";
import { PERSON_ZONE_HINT, zoneList } from "./person-dialog";
import type { PickMember } from "./route-dialog";
import { CheckLine } from "./terms-dialog";

/** The Edit person form's state; dates as typed (empty = none). */
export interface PersonEditDraft {
  displayName: string;
  hasAccount: boolean;
  userId: string | null;
  status: HrPersonStatus;
  startDate: string;
  endDate: string;
  groupIds: string[];
  /** 07.20 (D-22): null = the organization's HR zone. */
  timeZone: string | null;
  notes: string;
}

const STATUSES: readonly HrPersonStatus[] = ["onboarding", "active", "left"];

export function editDraftOf(p: HrPerson): PersonEditDraft {
  return {
    displayName: p.displayName,
    hasAccount: p.userId !== null,
    userId: p.userId,
    status: p.status,
    startDate: p.startDate ?? "",
    endDate: p.endDate ?? "",
    groupIds: [...p.groupIds],
    timeZone: p.timeZone ?? null,
    notes: p.notes,
  };
}

export type PersonEdit =
  | {
      ok: true;
      /** `PATCH /hr/people/:id`: only the fields that changed (empty = nothing to send). */
      patch: Partial<HrPersonPatch>;
      /** `PUT /hr/people/:id/groups`: the whole new set, or null when the groups did not change. */
      groupIds: string[] | null;
    }
  | { ok: false; error: string };

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const lower = new Set(a.map((x) => x.toLowerCase()));
  return (
    lower.size === new Set(b.map((x) => x.toLowerCase())).size && b.every((x) => lower.has(x.toLowerCase()))
  );
};

/**
 * What Save sends: only the fields that differ from the stored record, compared the way the API stores them (trimmed
 * name and notes, empty date = null). Groups go through their own route, so they come back apart.
 */
export function personPatchFrom(original: HrPerson, d: PersonEditDraft): PersonEdit {
  const displayName = d.displayName.trim();
  if (displayName === "") return { ok: false, error: "Enter the person's name." };
  if (d.hasAccount && !d.userId) {
    return { ok: false, error: "Pick the member, or untick Has a workspace account." };
  }
  const startDate = d.startDate.trim();
  if (startDate === "") return { ok: false, error: "Enter the start date." };
  const endDate = d.endDate.trim() || null;
  if (endDate && endDate < startDate) {
    return { ok: false, error: "The end date can't be before the start date." };
  }
  const patch: Partial<HrPersonPatch> = {};
  const userId = d.hasAccount ? d.userId : null;
  if ((userId ?? "").toLowerCase() !== (original.userId ?? "").toLowerCase()) patch.userId = userId;
  if (displayName !== original.displayName) patch.displayName = displayName;
  if (d.status !== original.status) patch.status = d.status;
  if (startDate !== original.startDate) patch.startDate = startDate;
  if (endDate !== original.endDate) patch.endDate = endDate;
  const notes = d.notes.trim();
  if (notes !== original.notes.trim()) patch.notes = notes;
  if ((d.timeZone ?? null) !== (original.timeZone ?? null)) patch.timeZone = d.timeZone;
  return { ok: true, patch, groupIds: sameSet(d.groupIds, original.groupIds) ? null : [...d.groupIds] };
}

/** The API's refusals in words a manager can act on; anything else keeps the server's own message. */
export function editErrorText(err: unknown): string {
  if (isApiError(err)) {
    if (err.code === "user_already_linked") {
      return "That member is already linked to another person. Unlink them on that person's page first.";
    }
    if (err.code === "member_not_found") {
      return "That member is no longer active in this workspace. Pick another one.";
    }
    if (err.code === "group_not_found") {
      return "One of the groups was archived or removed. Reload the page and pick the groups again.";
    }
    if (err.code === "person_not_found") return "This person was removed. Go back to All people.";
  }
  return errorMessage(err);
}

/** Active members nobody else links, plus this person's own member, sorted by name. */
export function editMembers(
  all: readonly { userId: string; displayName: string; status: string }[],
  linkedUserIds: readonly (string | null)[],
  ownUserId: string | null,
): PickMember[] {
  const linked = new Set(linkedUserIds.filter((id): id is string => id !== null && id !== ownUserId));
  return all
    .filter((m) => m.userId === ownUserId || (m.status === "active" && !linked.has(m.userId)))
    .map((m) => ({ userId: m.userId, displayName: m.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** The Edit person fields (testable in node). The API's refusal is shown inline above the one submit. */
export function PersonEditForm({
  person,
  members,
  groups,
  orgTimeZone,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  person: HrPerson;
  members: readonly PickMember[];
  groups: readonly HrGroup[];
  /** The organization's HR zone, named in the default option. */
  orgTimeZone?: string | undefined;
  saving: boolean;
  error: string | null;
  onSubmit: (edit: Extract<PersonEdit, { ok: true }>) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<PersonEditDraft>(() => editDraftOf(person));
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<PersonEditDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const shown = localError ?? error;
  const zones = useMemo(zoneList, []);
  // Live groups, plus any archived group the person is still in (the API keeps it until it is unticked).
  const shownGroups = groups.filter((g) => g.archivedAt === null || person.groupIds.includes(g.id));
  const knownMember = draft.userId === null || members.some((m) => m.userId === draft.userId);
  const knownZone = draft.timeZone === null || zones.includes(draft.timeZone);

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const built = personPatchFrom(person, draft);
        if (built.ok) onSubmit(built);
        else setLocalError(built.error);
      }}
    >
      <FormField id="hr-edit-name" label="Name">
        <Input
          id="hr-edit-name"
          value={draft.displayName}
          maxLength={120}
          required
          autoComplete="off"
          onChange={(e) => set({ displayName: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <CheckLine
        id="hr-edit-has-account"
        checked={draft.hasAccount}
        onChange={(hasAccount) => set({ hasAccount, userId: hasAccount ? draft.userId : null })}
      >
        Has a workspace account
        <span className="block text-muted-foreground text-xs">
          Untick to unlink the account. The record and its history stay.
        </span>
      </CheckLine>
      {draft.hasAccount ? (
        <FormField id="hr-edit-member" label="Member">
          <select
            id="hr-edit-member"
            value={draft.userId ?? ""}
            onChange={(e) => set({ userId: e.target.value || null })}
            className={NATIVE_SELECT}
          >
            <option value="">Pick a member</option>
            {knownMember || draft.userId === null ? null : (
              <option value={draft.userId}>A former member</option>
            )}
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName}
              </option>
            ))}
          </select>
        </FormField>
      ) : null}
      <FormField id="hr-edit-status" label="Status">
        <select
          id="hr-edit-status"
          value={draft.status}
          onChange={(e) => {
            const status = STATUSES.find((s) => s === e.target.value);
            if (status) set({ status });
          }}
          className={NATIVE_SELECT}
        >
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {personStatusLabel(s)}
            </option>
          ))}
        </select>
      </FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-edit-start" label="Start date">
          <Input
            id="hr-edit-start"
            type="date"
            value={draft.startDate}
            required
            onChange={(e) => set({ startDate: e.target.value })}
            className={TOUCH}
          />
        </FormField>
        <FormField id="hr-edit-end" label="End date" hint="Leave empty while they still work here.">
          <Input
            id="hr-edit-end"
            type="date"
            value={draft.endDate}
            onChange={(e) => set({ endDate: e.target.value })}
            aria-describedby="hr-edit-end-hint"
            className={TOUCH}
          />
        </FormField>
      </div>
      <FormField id="hr-edit-zone" label="Time zone" hint={PERSON_ZONE_HINT}>
        <select
          id="hr-edit-zone"
          value={draft.timeZone ?? ""}
          onChange={(e) => set({ timeZone: e.target.value || null })}
          aria-describedby="hr-edit-zone-hint"
          className={NATIVE_SELECT}
        >
          <option value="">
            {orgTimeZone ? `Same as the organization (${orgTimeZone})` : "Same as the organization"}
          </option>
          {knownZone || draft.timeZone === null ? null : (
            <option value={draft.timeZone}>{draft.timeZone}</option>
          )}
          {zones.map((z) => (
            <option key={z} value={z}>
              {z}
            </option>
          ))}
        </select>
      </FormField>
      <fieldset className="grid gap-1">
        <legend className="mb-1 font-medium text-sm">Groups</legend>
        {shownGroups.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No groups yet. Add them in HR › Settings.</p>
        ) : (
          <div className="grid gap-x-4 sm:grid-cols-2">
            {shownGroups.map((g) => (
              <CheckLine
                key={g.id}
                id={`hr-edit-group-${g.id}`}
                checked={draft.groupIds.includes(g.id)}
                onChange={(on) =>
                  set({
                    groupIds: on ? [...draft.groupIds, g.id] : draft.groupIds.filter((id) => id !== g.id),
                  })
                }
              >
                {g.archivedAt === null ? g.name : `${g.name} (archived)`}
              </CheckLine>
            ))}
          </div>
        )}
      </fieldset>
      <FormField id="hr-edit-notes" label="Notes">
        <Textarea
          id="hr-edit-notes"
          value={draft.notes}
          maxLength={2000}
          rows={3}
          onChange={(e) => set({ notes: e.target.value })}
        />
      </FormField>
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
          Save changes
        </Button>
      </div>
    </form>
  );
}

/**
 * Edit person in a dialog (managers): sends only the changed fields, then the groups when they changed. If the groups
 * are refused after the details were saved, the dialog stays open and a retry only sends what still differs.
 */
export function PersonEditDialog({
  open,
  onOpenChange,
  person,
  members,
  groups,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  person: HrPerson;
  /** Every workspace member; the dialog keeps the active ones nobody else links. */
  members: readonly { userId: string; displayName: string; status: string }[];
  groups: readonly HrGroup[];
}) {
  const patch = usePatchPerson();
  const setGroups = useSetPersonGroups();
  const settings = useHrSettings(open);
  const people = useHrPeople(open);
  const [error, setError] = useState<string | null>(null);
  const pickable = editMembers(
    members,
    (people.data ?? []).map((p) => p.userId),
    person.userId,
  );
  const close = () => {
    patch.reset();
    setGroups.reset();
    setError(null);
    onOpenChange(false);
  };

  async function submit(edit: Extract<PersonEdit, { ok: true }>) {
    setError(null);
    const hasPatch = Object.keys(edit.patch).length > 0;
    if (!hasPatch && edit.groupIds === null) {
      close();
      return;
    }
    if (hasPatch) {
      try {
        await patch.mutateAsync({ personId: person.id, patch: edit.patch });
      } catch (err) {
        setError(editErrorText(err));
        return;
      }
    }
    if (edit.groupIds !== null) {
      try {
        await setGroups.mutateAsync({ personId: person.id, groupIds: edit.groupIds });
      } catch (err) {
        setError(
          hasPatch
            ? `The details were saved, but the groups were refused: ${editErrorText(err)}`
            : editErrorText(err),
        );
        return;
      }
    }
    toast.success(`${edit.patch.displayName ?? person.displayName} saved`);
    close();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit person</DialogTitle>
          <DialogDescription>Pay terms are changed from the Terms tab, never here.</DialogDescription>
        </DialogHeader>
        <PersonEditForm
          key={open ? "open" : "closed"}
          person={person}
          members={pickable}
          groups={groups}
          orgTimeZone={settings.data?.timeZone}
          saving={patch.isPending || setGroups.isPending}
          error={error}
          onCancel={close}
          onSubmit={(edit) => void submit(edit)}
        />
      </DialogContent>
    </Dialog>
  );
}
