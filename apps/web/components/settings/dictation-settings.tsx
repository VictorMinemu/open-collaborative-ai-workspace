"use client";

import {
  DICTATION_ENGINE_META,
  DICTATION_ERRORS,
  type DictationEngine,
  type DictationKeySource,
  type DictationLanguageCode,
  type DictationSettings,
  type UpdateDictationSettingsRequest,
} from "@ocw/contracts";
import { KeyRound } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { onRadioGroupKeyDown, RowCheck, radioRowClass } from "@/components/work-zone/new-session-sections";
import { errorMessage, isApiError } from "@/lib/api";
import { useDictationSettings, useSaveDictationSettings } from "@/lib/dictation-queries";
import {
  type DictationDraft,
  dictationLanguageOptions,
  dictationSettingsPatch,
  dictationStatusLine,
  draftErrors,
  draftFrom,
  ENGINE_COST_LINE,
  type EngineValue,
  engineChoices,
  engineDefaultModel,
  modelChoices,
  SELF_HOSTED_MISSING_LINE,
} from "@/lib/dictation-settings";
import { cn } from "@/lib/utils";

/**
 * Settings › Dictation (07.13.1.1.5 D-01, D-02, ADR-0052): the organization's speech-to-text engine, its model, its key,
 * the organization's language and the minutes each person may dictate a day. The API decides and validates everything
 * again; a key typed here lives only in the save's variables and is never shown back, only `••••••••{hint}`.
 */
export function DictationSettingsCard() {
  const query = useDictationSettings();
  const save = useSaveDictationSettings();
  const locale = typeof navigator === "undefined" ? "en" : navigator.language;
  return (
    <section className="grid gap-3" aria-labelledby="dictation-heading" data-testid="dictation-settings-card">
      <div>
        <h2 id="dictation-heading" className="font-semibold text-[15px] tracking-tight">
          Organization engine
        </h2>
        <p className="mt-0.5 text-muted-foreground text-sm">
          Everyone dictates through this engine, in the language they choose for themselves.
        </p>
      </div>
      {query.isPending ? (
        <Skeleton className="h-[34rem] rounded-2xl" />
      ) : query.isError ? (
        isApiError(query.error, 403) ? (
          <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
            {errorMessage(query.error)}
          </p>
        ) : (
          <div className="rounded-2xl border bg-card">
            <ServerUnreachable
              title="Couldn't load the dictation settings"
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </div>
        )
      ) : (
        <DictationSettingsForm
          settings={query.data}
          saving={save.isPending}
          onSave={(patch) => save.mutateAsync(patch)}
          locale={locale}
        />
      )}
    </section>
  );
}

/** A labelled Base UI select (the trigger is a button, named through `aria-labelledby`); 44 px on phones. */
export function SelectField({
  label,
  hint,
  testId,
  items,
  value,
  onChange,
  children,
  below,
  disabled = false,
}: {
  label: string;
  hint?: ReactNode;
  testId: string;
  items: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  below?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <span id={`${id}-label`} className="font-medium text-sm leading-none">
        {label}
      </span>
      <Select
        items={items}
        value={value}
        disabled={disabled}
        onValueChange={(v) => v !== null && onChange(String(v))}
      >
        <SelectTrigger
          aria-labelledby={`${id}-label`}
          aria-describedby={hint ? `${id}-hint` : undefined}
          data-testid={testId}
          className="h-11 sm:h-9"
        />
        <SelectContent>{children}</SelectContent>
      </Select>
      {below}
      {hint ? (
        <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

type CloudEngine = "groq" | "openai";
const isCloud = (e: DictationEngine | null): e is CloudEngine => e === "groq" || e === "openai";

/**
 * The form (markup, testable in node): one draft, one Save that sends only what changed (engine, model and key travel
 * in one `PUT`, or the API refuses a cloud engine without a key). A refused save keeps the draft and shows the API's
 * fixed sentence; a saved one forgets the typed key.
 */
export function DictationSettingsForm({
  settings,
  saving,
  onSave,
  locale = "en",
}: {
  settings: DictationSettings;
  saving: boolean;
  onSave: (patch: UpdateDictationSettingsRequest) => Promise<DictationSettings>;
  locale?: string;
}) {
  const [base, setBase] = useState(settings);
  const [draft, setDraft] = useState<DictationDraft>(() => draftFrom(settings));
  const [replacing, setReplacing] = useState(false);
  const capId = useId();
  const keyId = useId();

  // Newer saved settings (a save elsewhere, a refetch) replace an untouched draft; edits in progress stay.
  if (settings !== base) {
    setBase(settings);
    if (dictationSettingsPatch(base, draft) === null) setDraft(draftFrom(settings));
  }

  const languages = useMemo(() => dictationLanguageOptions(locale), [locale]);
  const patch = dictationSettingsPatch(settings, draft);
  const errors = draftErrors(draft, settings);
  const hasErrors = Object.keys(errors).length > 0;
  const engine = draft.engine;
  const engines = engineChoices(settings);
  const models = modelChoices(engine, settings);
  const chosenModel = models.options.find((m) => m.id === draft.model);

  function chooseEngine(value: EngineValue) {
    const next = value === "off" ? null : value;
    setReplacing(false);
    setDraft((d) => ({
      ...d,
      engine: next,
      model: next === settings.engine && settings.model ? settings.model : engineDefaultModel(next, settings),
      apiKey: "",
    }));
  }

  async function submit() {
    if (!patch || hasErrors) return;
    try {
      const saved = await onSave(patch);
      setBase(saved);
      setDraft(draftFrom(saved));
      setReplacing(false);
      toast.success("Saved");
    } catch (err) {
      toast.error("Couldn't save dictation settings", { description: errorMessage(err) });
    }
  }

  const selfHostedDown = !settings.selfHosted.available;
  return (
    <form
      className="overflow-hidden rounded-2xl border bg-card shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-start gap-2.5 border-b bg-muted/30 px-4 py-3 sm:px-5">
        <span
          aria-hidden
          className={cn(
            "mt-1.5 size-2 shrink-0 rounded-full",
            settings.engine ? "bg-emerald-500" : "bg-muted-foreground/40",
          )}
        />
        <p data-testid="dictation-status" className="min-w-0 font-medium text-sm leading-relaxed">
          {dictationStatusLine(settings)}
        </p>
      </div>
      <div className="grid gap-6 p-4 sm:p-5">
        <SelectField
          label="Engine"
          testId="dictation-engine"
          items={engines.map((c) => ({ value: c.value, label: c.label }))}
          value={engine ?? "off"}
          onChange={(v) => chooseEngine(v as EngineValue)}
          below={
            engine === "self_hosted" && selfHostedDown ? (
              <p role="alert" className="text-[13px] text-destructive">
                {DICTATION_ERRORS.dictation_self_hosted_unavailable.message}
              </p>
            ) : selfHostedDown && settings.engine !== "self_hosted" ? (
              <p data-testid="dictation-self-hosted-missing" className="text-[13px] text-muted-foreground">
                {SELF_HOSTED_MISSING_LINE}
              </p>
            ) : null
          }
        >
          {engines.map((c) => (
            <SelectItem key={c.value} value={c.value} className="max-md:min-h-11">
              {c.label}
            </SelectItem>
          ))}
        </SelectField>
        {engine === null ? null : (
          <div className="grid gap-3">
            {models.readOnly ? (
              <div className="grid gap-2">
                <span className="font-medium text-sm leading-none">Model</span>
                <p
                  data-testid="dictation-model"
                  className="break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-[13px]"
                >
                  {draft.model}
                </p>
                <p className="text-[13px] text-muted-foreground">Set by the server (OCW_WHISPER_MODEL).</p>
              </div>
            ) : (
              <SelectField
                label="Model"
                testId="dictation-model"
                hint={chosenModel?.hint}
                items={models.options.map((m) => ({ value: m.id, label: m.label }))}
                value={draft.model ?? ""}
                onChange={(v) => setDraft((d) => ({ ...d, model: v }))}
              >
                {models.options.map((m) => (
                  <SelectItem key={m.id} value={m.id} className="max-md:min-h-11">
                    <span className="grid gap-0.5 py-0.5">
                      <span>{m.label}</span>
                      <span className="text-muted-foreground text-xs">{m.hint}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectField>
            )}
            <p
              data-testid="dictation-cost"
              className={cn(
                "rounded-lg border px-3 py-2 text-[13px] leading-snug",
                DICTATION_ENGINE_META[engine].metered
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                  : "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
              )}
            >
              {ENGINE_COST_LINE[engine]}
            </p>
          </div>
        )}
        {isCloud(engine) ? (
          <KeySection
            engine={engine}
            settings={settings}
            draft={draft}
            setDraft={setDraft}
            replacing={replacing}
            setReplacing={setReplacing}
            inputId={keyId}
            errors={errors}
          />
        ) : null}
        <SelectField
          label="Organization language"
          testId="dictation-org-language"
          hint="Members can choose their own in Settings › Dictation language."
          items={languages.map((l) => ({ value: l.code, label: l.name }))}
          value={draft.defaultLanguage}
          onChange={(v) => setDraft((d) => ({ ...d, defaultLanguage: v as DictationLanguageCode }))}
        >
          {languages.map((l) => (
            <SelectItem key={l.code} value={l.code} className="max-md:min-h-11">
              {l.name}
            </SelectItem>
          ))}
        </SelectField>
        <FormField
          id={capId}
          label="Minutes per person per day"
          hint="Resets at midnight UTC."
          error={errors.dailyMinutesCap}
        >
          <Input
            id={capId}
            data-testid="dictation-daily-minutes"
            inputMode="numeric"
            autoComplete="off"
            value={draft.dailyMinutesCap}
            onChange={(e) => setDraft((d) => ({ ...d, dailyMinutesCap: e.target.value }))}
            aria-invalid={!!errors.dailyMinutesCap}
            aria-describedby={describedBy(capId, errors.dailyMinutesCap, "hint")}
            className="h-11 w-full sm:h-9 sm:w-40"
          />
        </FormField>
      </div>
      <div className="flex justify-end border-t bg-muted/20 px-4 py-3 sm:px-5">
        <Button
          type="submit"
          data-testid="dictation-save"
          disabled={!patch || hasErrors || saving}
          className="h-11 w-full sm:h-9 sm:w-auto"
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}

/**
 * Where a Groq or OpenAI key comes from: the one in Settings › Models (disabled with the contract's sentence when that
 * key is not usable) or one for dictation only, saved as `••••••••{hint}` with Replace key, else a password field.
 */
function KeySection({
  engine,
  settings,
  draft,
  setDraft,
  replacing,
  setReplacing,
  inputId,
  errors,
}: {
  engine: CloudEngine;
  settings: DictationSettings;
  draft: DictationDraft;
  setDraft: (update: (d: DictationDraft) => DictationDraft) => void;
  replacing: boolean;
  setReplacing: (on: boolean) => void;
  inputId: string;
  errors: ReturnType<typeof draftErrors>;
}) {
  const key = settings.keys[engine];
  const source = draft.keySource[engine];
  const savedHint = key.source === "own" ? key.hint : null;
  const showSaved = source === "own" && savedHint !== null && !replacing;
  const typed = draft.apiKey.trim().length > 0;
  const choose = (next: DictationKeySource) =>
    setDraft((d) => ({ ...d, keySource: { ...d.keySource, [engine]: next }, apiKey: "" }));
  const rows: { value: DictationKeySource; label: string; hint: string; disabled: boolean }[] = [
    {
      value: "models",
      label: "Use the key in Settings › Models",
      hint: key.modelsKeyAvailable
        ? "The same key your organization's models already use."
        : DICTATION_ERRORS.dictation_models_key_unavailable.message,
      disabled: !key.modelsKeyAvailable && source !== "models",
    },
    {
      value: "own",
      label: "Use a key for dictation only",
      hint: "Kept in the secret store. Only its last 4 characters are shown.",
      disabled: false,
    },
  ];
  return (
    <div className="grid gap-2">
      <span className="font-medium text-sm leading-none" aria-hidden>
        API key
      </span>
      <div
        className="divide-y overflow-hidden rounded-lg border"
        role="radiogroup"
        aria-label="API key"
        onKeyDown={(e) => onRadioGroupKeyDown(e)}
      >
        {rows.map((row) => {
          const selected = source === row.value;
          return (
            <button
              key={row.value}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              disabled={row.disabled}
              data-testid={`dictation-key-source-${row.value}`}
              onClick={() => {
                if (!selected) choose(row.value);
              }}
              className={cn(radioRowClass, "min-h-11 items-start")}
            >
              <span className={cn("grid min-w-0 flex-1 gap-0.5", row.disabled && "opacity-60")}>
                <span className="font-medium text-[13px] leading-tight">{row.label}</span>
                <span className="text-muted-foreground text-xs leading-snug">{row.hint}</span>
              </span>
              <RowCheck checked={selected} />
            </button>
          );
        })}
      </div>
      {errors.keySource ? (
        <p role="alert" className="text-[13px] text-destructive">
          {errors.keySource}
        </p>
      ) : null}
      {source !== "own" ? null : showSaved ? (
        <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-muted/30 px-3 py-1.5">
          <KeyRound aria-hidden className="size-3.5 text-muted-foreground" />
          <span data-testid="dictation-key-saved" className="font-mono text-[13px] tracking-wider">
            ••••••••{savedHint}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="dictation-replace-key"
            onClick={() => setReplacing(true)}
            className="ml-auto max-md:min-h-11"
          >
            Replace key
          </Button>
        </div>
      ) : (
        <FormField
          id={inputId}
          label={`${DICTATION_ENGINE_META[engine].label} API key`}
          error={typed ? errors.apiKey : undefined}
          hint={errors.apiKey ?? "Saved when you press Save, then never shown again."}
          action={
            savedHint !== null ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setReplacing(false);
                  setDraft((d) => ({ ...d, apiKey: "" }));
                }}
                className="max-md:min-h-11"
              >
                Keep saved key
              </Button>
            ) : null
          }
        >
          <Input
            id={inputId}
            data-testid="dictation-api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft.apiKey}
            onChange={(e) => {
              const apiKey = e.target.value;
              setDraft((d) => ({ ...d, apiKey }));
            }}
            aria-invalid={typed && !!errors.apiKey}
            aria-describedby={describedBy(inputId, typed ? errors.apiKey : undefined, "hint")}
            className="h-11 font-mono text-[13px] sm:h-9"
          />
        </FormField>
      )}
    </div>
  );
}
