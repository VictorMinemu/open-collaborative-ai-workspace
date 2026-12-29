"use client";

import {
  type HrProfileError,
  type HrProfileErrorCode,
  type HrProfileField,
  type HrProfilePut,
  type HrProfileVersion,
  type HrProfileView,
  profileValueOf,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, IdCard } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import { useDecideApproval } from "@/lib/approval-queries";
import { clockFormat } from "@/lib/clock";
import { instantDateLabel } from "@/lib/hr-format";
import { hrProfileKeys, profileFieldErrors, useMyProfile, useSaveMyProfile } from "@/lib/hr-profile-queries";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.21-11 (D-21, D-22, D-28, PD-14): My HR › Profile. The fields the organization collects as one plain form (labels
 * above inputs, one Save), the state the API derived ("Complete" or "Missing: …"), the HR agent's summary waiting for
 * the person's answer, and who changed the record and how (never a value in the history). `ProfileFormView` is pure
 * (static-markup tests) and is reused by the managers' edit (plan 12) with `mode="manager"`. The browser never decides
 * completeness or validity: it shows the API's state and field codes (T-07.21-11-02).
 */

export const NO_FIELDS_LINE = "Your organization has not set up profile fields yet.";
export const NO_PROFILE_RECORD_LINE = "You don't have an HR record yet. Ask an HR manager.";

/** ISO 3166-1 alpha-2, every officially assigned code (the API accepts any two capital letters). */
export const COUNTRY_CODES: readonly string[] = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO " +
  "JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR " +
  "MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO " +
  "RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV " +
  "TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" ");

let countryOptions: { code: string; name: string }[] | null = null;

/** Every code with its English name (`Intl.DisplayNames`, no dependency), sorted by name. */
function countries(): { code: string; name: string }[] {
  if (countryOptions) return countryOptions;
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  countryOptions = COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  );
  return countryOptions;
}

/** A field code from the API in a plain sentence (never the value). */
export function profileErrorText(code: HrProfileErrorCode, field: HrProfileField | undefined): string {
  switch (code) {
    case "unknown_field":
      return "This field is no longer collected. Reload the page.";
    case "too_long":
      return field?.kind === "textarea"
        ? "Too long. Keep it under 1,000 characters."
        : "Too long. Keep it under 200 characters.";
    case "multiline":
      return "Keep it on one line.";
    case "date_invalid":
      return "Use a real date, after 1 January 1900.";
    case "country_invalid":
      return "Choose a country from the list.";
    case "phone_invalid":
      return "Use digits, spaces and an optional + (6 to 24 characters).";
    case "invalid":
      return "This value can't be saved.";
  }
}

function timeOf(iso: string, timeZone: string | undefined): string {
  return clockFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

/** "8 Dec 2026 10:12" in `timeZone` (default: the browser's). */
export function whenLabel(iso: string, timeZone?: string): string {
  return `${instantDateLabel(iso, timeZone)} ${timeOf(iso, timeZone)}`;
}

const VIA: Record<HrProfileVersion["via"], string> = {
  panel: "from the panel",
  agent: "confirmed from the HR agent's summary",
  manager: "edited by an HR manager",
  import: "imported",
};

/**
 * Who and how, in words, for the table's columns and the phone line (the person's own page says "you" for the summary
 * they confirmed). Never a value (PD-08).
 */
export function versionWords(
  v: HrProfileVersion,
  mode: "own" | "manager",
): { who: string; how: string; line: string } {
  if (v.via === "agent" && v.state === "proposed") {
    return {
      who: "HR agent",
      how: "summary waiting for an answer",
      line: "HR agent summary waiting for an answer",
    };
  }
  if (v.via === "agent" && mode === "own") {
    return { who: "You", how: VIA.agent, line: "HR agent summary you confirmed" };
  }
  const who = v.by.label || (v.via === "import" ? "Import" : "Someone");
  return { who, how: VIA[v.via], line: `${who} · ${VIA[v.via]}` };
}

/** The approval decision for the viewer's own waiting summary: its own id and the hash of what the card showed. */
export function pendingDecision(
  pending: NonNullable<HrProfileView["pending"]>,
  outcome: "approved" | "denied",
): { id: string; outcome: "approved" | "denied"; actionHash: string } {
  return { id: pending.approvalId, outcome, actionHash: pending.actionHash };
}

export const PENDING_LINE = "The HR agent prepared this summary from your chat. Is it right?";

/** The HR agent's summary waiting for the person's answer (D-22): label: value pairs and two answers. */
function PendingSummary({
  view,
  deciding,
  onDecide,
}: {
  view: HrProfileView;
  deciding: boolean;
  onDecide: (outcome: "approved" | "denied") => void;
}) {
  const pending = view.pending;
  if (!pending) return null;
  const labels = new Map(view.fields.map((f) => [f.key, f.label]));
  const rows = Object.entries(pending.values).filter(([key]) => labels.has(key));
  return (
    <section
      aria-labelledby="hr-profile-pending-heading"
      data-testid="hr-profile-pending"
      className="rounded-2xl border border-sky-300 bg-sky-50 p-4 shadow-xs sm:p-5 dark:border-sky-500/30 dark:bg-sky-500/10"
    >
      <h2
        id="hr-profile-pending-heading"
        className="font-semibold text-[15px] text-sky-950 tracking-tight dark:text-sky-100"
      >
        {PENDING_LINE}
      </h2>
      <ul className="mt-3 grid gap-1 text-sm">
        {rows.map(([key, value]) => (
          <li key={key} className="break-words">
            <span className="text-muted-foreground">{labels.get(key)}:</span> {value}
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          data-testid="hr-profile-confirm"
          className={cn(TOUCH, "max-sm:w-full")}
          disabled={deciding}
          onClick={() => onDecide("approved")}
        >
          {deciding ? <Spinner /> : null}
          Confirm
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="hr-profile-reject"
          className={cn(TOUCH, "max-sm:w-full")}
          disabled={deciding}
          onClick={() => onDecide("denied")}
        >
          Something's wrong
        </Button>
      </div>
    </section>
  );
}

export interface ProfileFormViewProps {
  view: HrProfileView;
  /** The values as typed (field key → text). */
  draft: Readonly<Record<string, string>>;
  /** The API's field errors of the last save (keys and codes). */
  errors: readonly HrProfileError[];
  onChange: (key: string, value: string) => void;
  onSave: () => void;
  saving: boolean;
  /** The person's answer (`approved` Confirm, `denied` the reject button) on the HR agent's waiting summary. */
  onDecide: (outcome: "approved" | "denied") => void;
  deciding: boolean;
  /** A refusal that is not about one field (e.g. `profile_too_large`). */
  formError?: string | null;
  /** `own`: the person's page; `manager`: an HR manager editing someone (plan 12). */
  mode?: "own" | "manager";
  /** Dates in the history (default: the browser's zone). */
  timeZone?: string;
}

const controlId = (key: string) => `hr-profile-${key}`;

function StatusLine({ view }: { view: HrProfileView }) {
  if (view.state === "complete") {
    return (
      <p
        data-testid="hr-profile-status"
        className="flex items-center gap-2 font-medium text-emerald-800 text-sm dark:text-emerald-300"
      >
        <CheckCircle2 aria-hidden className="size-4 shrink-0" />
        Complete
      </p>
    );
  }
  return (
    <p
      data-testid="hr-profile-status"
      className="flex items-start gap-2 font-medium text-amber-900 text-sm dark:text-amber-200"
    >
      <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      {view.missing.length > 0 ? `Missing: ${view.missing.join(", ")}` : "Not started"}
    </p>
  );
}

function FieldControl({
  field,
  value,
  error,
  disabled,
  onChange,
}: {
  field: HrProfileField;
  value: string;
  error: string | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const id = controlId(field.key);
  const common = {
    id,
    value,
    disabled,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy(id, error),
    required: field.required,
  } as const;
  switch (field.kind) {
    case "textarea":
      return <Textarea {...common} rows={3} maxLength={1000} onChange={(e) => onChange(e.target.value)} />;
    case "country": {
      const list = countries();
      const known = value === "" || list.some((c) => c.code === value);
      return (
        <select {...common} onChange={(e) => onChange(e.target.value)} className={NATIVE_SELECT}>
          <option value="">Choose a country</option>
          {known ? null : <option value={value}>{value}</option>}
          {list.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
      );
    }
    case "date":
      return (
        <Input
          {...common}
          type="date"
          min="1900-01-01"
          onChange={(e) => onChange(e.target.value)}
          className={cn(TOUCH, "sm:max-w-xs")}
        />
      );
    case "phone":
      return (
        <Input
          {...common}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          maxLength={24}
          onChange={(e) => onChange(e.target.value)}
          className={cn(TOUCH, "sm:max-w-xs")}
        />
      );
    case "text":
      return (
        <Input
          {...common}
          type="text"
          maxLength={200}
          onChange={(e) => onChange(e.target.value)}
          className={TOUCH}
        />
      );
  }
}

function History({
  versions,
  mode,
  timeZone,
}: {
  versions: HrProfileView["versions"];
  mode: "own" | "manager";
  timeZone: string | undefined;
}) {
  return (
    <HrSection
      title="History"
      description="Who changed this record and how. Values are never shown here."
      testId="hr-profile-history"
      bodyClassName="p-0 sm:p-0"
    >
      {versions.length === 0 ? (
        <HrEmptyLine>No changes yet.</HrEmptyLine>
      ) : (
        <>
          <div className={HR_TABLE.wrap}>
            <table className={HR_TABLE.table}>
              <caption className="sr-only">Profile changes, newest first</caption>
              <thead className={HR_TABLE.head}>
                <tr>
                  <th scope="col" className={HR_TABLE.th}>
                    Who
                  </th>
                  <th scope="col" className={HR_TABLE.th}>
                    How
                  </th>
                  <th scope="col" className={HR_TABLE.th}>
                    When
                  </th>
                </tr>
              </thead>
              <tbody className={HR_TABLE.body}>
                {versions.map((v) => {
                  const w = versionWords(v, mode);
                  return (
                    <tr key={v.id}>
                      <td className={HR_TABLE.td}>{w.who}</td>
                      <td className={HR_TABLE.td}>{w.how}</td>
                      <td className={cn(HR_TABLE.td, "tabular-nums")}>{whenLabel(v.createdAt, timeZone)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <ul className={HR_TABLE.stacked}>
            {versions.map((v) => {
              const w = versionWords(v, mode);
              return (
                <li key={v.id} className="px-4 py-2.5 text-sm">
                  {`${w.line} · ${whenLabel(v.createdAt, timeZone)}`}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </HrSection>
  );
}

export function ProfileFormView({
  view,
  draft,
  errors,
  onChange,
  onSave,
  saving,
  onDecide,
  deciding,
  formError = null,
  mode = "own",
  timeZone,
}: ProfileFormViewProps) {
  if (view.state === "no_fields") {
    return (
      <div className="rounded-2xl border bg-card shadow-xs" data-testid="hr-profile-no-fields">
        <EmptyState icon={IdCard} title="Nothing to fill in" description={NO_FIELDS_LINE} className="py-12" />
      </div>
    );
  }
  const byKey = new Map(view.fields.map((f) => [f.key, f]));
  const errorOf = new Map(errors.map((e) => [e.key, profileErrorText(e.code, byKey.get(e.key))]));
  return (
    <div className="grid max-w-2xl gap-4" data-testid="hr-profile">
      <PendingSummary view={view} deciding={deciding} onDecide={onDecide} />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        <HrSection
          title={mode === "own" ? "Your profile" : `${view.displayName}'s profile`}
          description={
            mode === "own"
              ? "Only you and the HR managers can see this."
              : "The person sees every change and who made it."
          }
          testId="hr-profile-form"
        >
          <div className="grid gap-5">
            <StatusLine view={view} />
            {view.fields.map((field) => (
              <FormField
                key={field.key}
                id={controlId(field.key)}
                label={
                  <>
                    {field.label}
                    {field.required ? (
                      <span className="font-normal text-muted-foreground"> (required)</span>
                    ) : null}
                  </>
                }
                error={errorOf.get(field.key)}
              >
                <FieldControl
                  field={field}
                  value={profileValueOf(draft, field.key)}
                  error={errorOf.get(field.key)}
                  disabled={!view.canEdit || saving}
                  onChange={(value) => onChange(field.key, value)}
                />
              </FormField>
            ))}
            {formError ? (
              <p role="alert" className="text-[13px] text-destructive">
                {formError}
              </p>
            ) : null}
            {view.canEdit ? (
              <div className="flex justify-end">
                <Button
                  type="submit"
                  data-testid="hr-profile-save"
                  className={cn(TOUCH, "max-sm:w-full")}
                  disabled={saving}
                >
                  {saving ? <Spinner /> : null}
                  Save
                </Button>
              </div>
            ) : null}
          </div>
        </HrSection>
      </form>
      <History versions={view.versions} mode={mode} timeZone={timeZone} />
    </div>
  );
}

/** `GET /hr/me/profile` answered `no_record`. */
export function ProfileNoRecordView() {
  return (
    <div className="rounded-2xl border bg-card shadow-xs" data-testid="hr-profile-no-record">
      <EmptyState
        icon={IdCard}
        title="No profile to show"
        description={NO_PROFILE_RECORD_LINE}
        className="py-12"
      />
    </div>
  );
}

function ProfileSkeleton() {
  return (
    <div aria-busy className="grid max-w-2xl gap-4" data-testid="hr-profile-loading">
      <Skeleton className="h-96 rounded-2xl" />
      <Skeleton className="h-32 rounded-2xl" />
    </div>
  );
}

/** Every configured key with its typed text ("" removes a value): the API merges and validates the whole set. */
export function profileBody(
  view: HrProfileView,
  draft: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(view.fields.map((f) => [f.key, profileValueOf(draft, f.key)]));
}

/**
 * The save body (review WR-04): the values and the version the draft was loaded from, which is not the view's current
 * version once a background refetch brought newer values under an edit in progress. The API answers 409
 * `profile_changed` when that version is no longer the current one, so a stale form never erases newer values.
 */
export function profilePut(
  view: HrProfileView,
  draft: Readonly<Record<string, string>>,
  draftVersionId: string | null,
): HrProfilePut {
  return { values: profileBody(view, draft), baseVersionId: draftVersionId };
}

/** The container: the caller's own profile, read and saved as themselves. */
export function MyProfile() {
  const profile = useMyProfile();
  const save = useSaveMyProfile();
  const decide = useDecideApproval();
  const qc = useQueryClient();
  const [base, setBase] = useState<HrProfileView | undefined>(undefined);
  const [draft, setDraft] = useState<Record<string, string>>({});
  /** The version the draft was loaded from (WR-04). */
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<HrProfileError[]>([]);

  // Newer server values replace an untouched draft; edits in progress stay (on the version they were loaded from).
  if (profile.data && profile.data !== base) {
    setBase(profile.data);
    if (!dirty) {
      setDraft({ ...profile.data.values });
      setDraftVersion(profile.data.currentVersionId);
    }
  }

  if (profile.isPending) return <ProfileSkeleton />;
  if (profile.isError && isApiError(profile.error, 404) && profile.error.code === "no_record") {
    return <ProfileNoRecordView />;
  }
  if (profile.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load your profile"
        onRetry={() => void profile.refetch()}
        retrying={profile.isFetching}
      />
    );
  }
  const view = profile.data;
  const fieldErrors = profileFieldErrors(save.error);
  return (
    <ProfileFormView
      view={view}
      draft={draft}
      errors={errors}
      formError={save.isError && fieldErrors.length === 0 ? errorMessage(save.error) : null}
      saving={save.isPending}
      deciding={decide.isPending}
      onDecide={(outcome) => {
        if (!view.pending) return;
        decide.mutate(pendingDecision(view.pending, outcome), {
          onSuccess: (out) => {
            if (out.status === "applied" || out.status === "approved") {
              toast.success("Thanks. Your profile is updated.");
            } else if (out.status === "denied") {
              toast.success("Thanks. Fix the values here, or tell the HR agent in your chat.");
            } else {
              toast.error("This summary is no longer waiting. Reload the page.");
            }
          },
          onError: (err) => toast.error(errorMessage(err)),
          // The approvals route decided; the profile (values, state, pending, history) is the server's again.
          onSettled: () => void qc.invalidateQueries({ queryKey: hrProfileKeys.all }),
        });
      }}
      onChange={(key, value) => {
        setDirty(true);
        setDraft((d) => ({ ...d, [key]: value }));
        setErrors((list) => list.filter((e) => e.key !== key));
      }}
      onSave={() =>
        save.mutate(profilePut(view, draft, draftVersion), {
          onSuccess: (saved) => {
            setDirty(false);
            setErrors([]);
            setDraft({ ...saved.values });
            setDraftVersion(saved.currentVersionId);
            toast.success(saved.state === "complete" ? "Saved. Your profile is complete." : "Saved");
          },
          onError: (err) => setErrors(profileFieldErrors(err)),
        })
      }
    />
  );
}
