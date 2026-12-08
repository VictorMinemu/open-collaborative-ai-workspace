"use client";

import {
  HR_PROFILE_FIELDS_MAX,
  HR_PROFILE_PRESET_A,
  type HrProfileField,
  type HrProfileFieldKind,
  type HrProfileFields,
} from "@ocw/contracts";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useHrAccess, useHrSettings, usePatchHrSettings } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";
import { HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.21-11 (D-21, PD-14): HR › Settings › Profile fields. What HR collects about each person, as a plain list: add a
 * field (label, type, required), move it up or down and remove it with labelled buttons (no drag-and-drop), or start
 * from the standard list (preset A). Keys are derived from labels and shown read-only. The view is pure (static-markup
 * tests); `ProfileFieldsCard` is the managers-only container saving through `PATCH /hr/settings { profileFields }`.
 * The API validates the list again; its refusal is shown here.
 */

const KIND_LABEL: Record<HrProfileFieldKind, string> = {
  text: "Short text",
  textarea: "Long text",
  date: "Date",
  country: "Country",
  phone: "Phone",
};
const KINDS = Object.keys(KIND_LABEL) as HrProfileFieldKind[];

const KEY_MAX = 32;
/** A stable empty list, so a settings row without fields does not look new on every render. */
const NO_FIELDS: HrProfileFields = [];

/** A stable key from a label: lowercase ASCII, words joined by `_`, starting with a letter, 2-32 characters. */
export function fieldKeyOf(label: string): string {
  let key = label
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (key === "") return "field";
  if (!/^[a-z]/.test(key)) key = `f_${key}`;
  if (key.length < 2) key = `${key}_field`;
  key = key.slice(0, KEY_MAX).replace(/_+$/, "");
  // Review WR-08: never the name of an Object.prototype member (the API refuses it).
  return key in Object.prototype ? `${key}_field` : key;
}

export interface AddDraft {
  label: string;
  kind: HrProfileFieldKind;
  required: boolean;
}

const EMPTY_ADD: AddDraft = { label: "", kind: "text", required: false };

/** The list with the new field at the end (label trimmed, key derived). */
export function addField(list: readonly HrProfileField[], add: AddDraft): HrProfileField[] {
  const label = add.label.trim();
  return [...list, { key: fieldKeyOf(label), label, kind: add.kind, required: add.required }];
}

/** The list with field `index` moved one place (`-1` up, `1` down); unchanged at either end. */
export function moveField(list: readonly HrProfileField[], index: number, delta: -1 | 1): HrProfileField[] {
  const to = index + delta;
  const out = [...list];
  const [a, b] = [out[index], out[to]];
  if (!a || !b) return out;
  out[index] = b;
  out[to] = a;
  return out;
}

/** Why the list can't be saved as it is, in words (null when it can). The API checks it again. */
export function fieldsProblem(list: readonly HrProfileField[]): string | null {
  if (list.length > HR_PROFILE_FIELDS_MAX)
    return `At most ${HR_PROFILE_FIELDS_MAX} fields. Remove one before saving.`;
  const seen = new Set<string>();
  for (const f of list) {
    if (seen.has(f.key)) return `Two fields use the key "${f.key}". Remove one or change its label.`;
    seen.add(f.key);
  }
  return null;
}

export interface ProfileFieldsCardViewProps {
  draft: readonly HrProfileField[];
  add: AddDraft;
  /** The list differs from the saved one. */
  dirty: boolean;
  saving: boolean;
  error: string | null;
  onAddChange: (patch: Partial<AddDraft>) => void;
  onAdd: () => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onRemove: (index: number) => void;
  onRequired: (index: number, required: boolean) => void;
  onUseStandard: () => void;
  onSave: () => void;
}

const ICON_BUTTON = "size-11 sm:size-9";

export function ProfileFieldsCardView({
  draft,
  add,
  dirty,
  saving,
  error,
  onAddChange,
  onAdd,
  onMove,
  onRemove,
  onRequired,
  onUseStandard,
  onSave,
}: ProfileFieldsCardViewProps) {
  const problem = fieldsProblem(draft);
  const newKey = add.label.trim() ? fieldKeyOf(add.label) : null;
  const seen = new Map<string, number>();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !problem) onSave();
      }}
    >
      <HrSection
        title="Profile fields"
        description="What HR collects about each person. Only the person and HR managers see the answers."
        testId="hr-profile-fields"
        bodyClassName="p-0 sm:p-0"
      >
        {draft.length === 0 ? (
          <div className="grid justify-items-center gap-3 border-b px-4 py-6 sm:px-5">
            <HrEmptyLine>No profile fields yet.</HrEmptyLine>
            <Button
              type="button"
              variant="outline"
              className={cn(TOUCH, "max-sm:w-full")}
              data-testid="hr-profile-fields-standard"
              onClick={onUseStandard}
            >
              Use the standard list
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto overscroll-x-contain border-b">
            <table className="w-full min-w-[30rem] text-sm">
              <caption className="sr-only">Profile fields, in the order people see them</caption>
              <thead className="border-b bg-muted/30 text-left text-muted-foreground text-xs">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium sm:pl-5">
                    Label
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-medium">
                    Type
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-medium">
                    Required
                  </th>
                  <th scope="col" className="px-4 py-2.5 sm:pr-5">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {draft.map((f, i) => {
                  // A repeated key (Save is then disabled) still gets its own row key and checkbox id.
                  const n = (seen.get(f.key) ?? 0) + 1;
                  seen.set(f.key, n);
                  const rowKey = n === 1 ? f.key : `${f.key}-${n}`;
                  const requiredId = `hr-profile-field-required-${rowKey}`;
                  return (
                    <tr key={rowKey} data-testid="hr-profile-field-row">
                      <td className="px-4 py-2 align-middle sm:pl-5">
                        <span className="block font-medium">{f.label}</span>
                        <code className="block text-muted-foreground text-xs">{f.key}</code>
                      </td>
                      <td className="px-3 py-2 align-middle">{KIND_LABEL[f.kind]}</td>
                      <td className="px-3 py-2 align-middle">
                        <label
                          htmlFor={requiredId}
                          className="inline-flex min-h-11 cursor-pointer items-center sm:min-h-9"
                        >
                          <input
                            id={requiredId}
                            type="checkbox"
                            checked={f.required}
                            onChange={(e) => onRequired(i, e.target.checked)}
                            className="size-4 accent-primary"
                          />
                          <span className="sr-only">Required: {f.label}</span>
                        </label>
                      </td>
                      <td className="px-4 py-2 align-middle sm:pr-5">
                        <span className="flex justify-end gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className={ICON_BUTTON}
                            aria-label={`Move ${f.label} up`}
                            disabled={i === 0}
                            onClick={() => onMove(i, -1)}
                          >
                            <ArrowUp aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className={ICON_BUTTON}
                            aria-label={`Move ${f.label} down`}
                            disabled={i === draft.length - 1}
                            onClick={() => onMove(i, 1)}
                          >
                            <ArrowDown aria-hidden />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className={cn(ICON_BUTTON, "text-destructive hover:text-destructive")}
                            aria-label={`Remove ${f.label}`}
                            onClick={() => onRemove(i)}
                          >
                            <Trash2 aria-hidden />
                          </Button>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <fieldset className="grid gap-3 border-b px-4 py-4 sm:px-5">
          <legend className="sr-only">Add a field</legend>
          <p aria-hidden className="font-medium text-sm">
            Add a field
          </p>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto_auto] sm:items-end">
            <FormField id="hr-profile-field-label" label="Label">
              <Input
                id="hr-profile-field-label"
                value={add.label}
                maxLength={60}
                onChange={(e) => onAddChange({ label: e.target.value })}
                aria-describedby="hr-profile-field-key"
                className={TOUCH}
              />
            </FormField>
            <FormField id="hr-profile-field-kind" label="Type">
              <select
                id="hr-profile-field-kind"
                value={add.kind}
                onChange={(e) => onAddChange({ kind: e.target.value as HrProfileFieldKind })}
                className={NATIVE_SELECT}
              >
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </FormField>
            <label
              htmlFor="hr-profile-field-new-required"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:min-h-9"
            >
              <input
                id="hr-profile-field-new-required"
                type="checkbox"
                checked={add.required}
                onChange={(e) => onAddChange({ required: e.target.checked })}
                className="size-4 accent-primary"
              />
              Required
            </label>
            <Button
              type="button"
              variant="outline"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={newKey === null}
              onClick={onAdd}
            >
              <Plus aria-hidden />
              Add field
            </Button>
          </div>
          <p id="hr-profile-field-key" className="text-[13px] text-muted-foreground">
            {newKey ? `Key: ${newKey}` : "The key is made from the label and can't change later."}
          </p>
        </fieldset>

        <div className="grid gap-3 px-4 py-4 sm:px-5">
          {problem ? (
            <p
              className="text-[13px] text-amber-800 dark:text-amber-300"
              data-testid="hr-profile-fields-problem"
            >
              {problem}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="submit"
              data-testid="hr-profile-fields-save"
              className={cn(TOUCH, "max-sm:w-full")}
              disabled={!dirty || problem !== null || saving}
            >
              {saving ? <Spinner /> : null}
              Save fields
            </Button>
          </div>
        </div>
      </HrSection>
    </form>
  );
}

/** Field lists compared by value (order matters: it is the order people see). */
function sameFields(a: readonly HrProfileField[], b: readonly HrProfileField[]): boolean {
  return (
    a.length === b.length &&
    a.every((f, i) => {
      const g = b[i];
      return (
        g !== undefined &&
        f.key === g.key &&
        f.label === g.label &&
        f.kind === g.kind &&
        f.required === g.required
      );
    })
  );
}

/** The editing state over the saved list; a newer saved list replaces an untouched draft. */
export function ProfileFieldsForm({
  saved,
  saving,
  error,
  onSave,
}: {
  saved: HrProfileFields;
  saving: boolean;
  error: string | null;
  onSave: (fields: HrProfileField[]) => Promise<unknown>;
}) {
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState<HrProfileField[]>(() => [...saved]);
  const [add, setAdd] = useState<AddDraft>(EMPTY_ADD);
  if (saved !== base) {
    setBase(saved);
    if (sameFields(base, draft)) setDraft([...saved]);
  }
  const dirty = !sameFields(saved, draft);
  return (
    <ProfileFieldsCardView
      draft={draft}
      add={add}
      dirty={dirty}
      saving={saving}
      error={error}
      onAddChange={(p) => setAdd((a) => ({ ...a, ...p }))}
      onAdd={() => {
        if (!add.label.trim()) return;
        setDraft((d) => addField(d, add));
        setAdd(EMPTY_ADD);
      }}
      onMove={(i, delta) => setDraft((d) => moveField(d, i, delta))}
      onRemove={(i) => setDraft((d) => d.filter((_, j) => j !== i))}
      onRequired={(i, required) => setDraft((d) => d.map((f, j) => (j === i ? { ...f, required } : f)))}
      onUseStandard={() => setDraft([...HR_PROFILE_PRESET_A])}
      onSave={() => {
        onSave(draft).then(
          () => toast.success("Profile fields saved"),
          // The mutation's error is shown inline under the list.
          () => {},
        );
      }}
    />
  );
}

/** Managers only (D-06); organizations not set up get nothing. The API refuses everyone else's writes anyway. */
export function ProfileFieldsCard() {
  const access = useHrAccess();
  const ready = (access.data?.manager ?? false) && (access.data?.setUp ?? false);
  const settings = useHrSettings(ready);
  const patch = usePatchHrSettings();
  if (!ready) return null;
  if (settings.isPending) return <Skeleton className="h-72 rounded-2xl" />;
  // The Agenda card above already reports a failed settings read.
  if (settings.isError) return null;
  return (
    <ProfileFieldsForm
      saved={settings.data.profileFields ?? NO_FIELDS}
      saving={patch.isPending}
      error={patch.isError ? errorMessage(patch.error) : null}
      onSave={(profileFields) => patch.mutateAsync({ profileFields })}
    />
  );
}
