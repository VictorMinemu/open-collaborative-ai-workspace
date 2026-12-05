"use client";

import { DICTATION_ERRORS, type DictationLanguage, type MyDictation } from "@ocw/contracts";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api";
import { useMyDictation, useSaveDictationLanguage } from "@/lib/dictation-queries";
import { dictationLanguageName, dictationLanguageOptions, usedTodayLine } from "@/lib/dictation-settings";
import { SelectField } from "./dictation-settings";

/**
 * Settings › Dictation language (07.13.1.1.5 D-03, ADR-0052): the member's own dictation language, sent to the engine
 * with every recording; `auto` only when they choose it. The organization's default otherwise. The API decides who may
 * dictate; a member can choose their language even before an admin chose an engine.
 */
export function DictationLanguageCard() {
  const query = useMyDictation(true);
  const save = useSaveDictationLanguage();
  const locale = typeof navigator === "undefined" ? "en" : navigator.language;
  return (
    <section
      className="grid gap-3"
      aria-labelledby="dictation-language-heading"
      data-testid="dictation-language-card"
    >
      <div>
        <h2 id="dictation-language-heading" className="font-semibold text-[15px] tracking-tight">
          Language you speak
        </h2>
        <p className="mt-0.5 text-muted-foreground text-sm">
          Telling the engine your language makes dictation faster and more accurate.
        </p>
      </div>
      {query.isPending ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : query.isError ? (
        <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          {errorMessage(query.error)}
        </p>
      ) : (
        <DictationLanguageForm
          my={query.data}
          locale={locale}
          saving={save.isPending}
          onChange={(language) => save.mutateAsync({ language })}
        />
      )}
    </section>
  );
}

/** The automatic choice's caveat, shown only while it is chosen. */
export const AUTO_HINT =
  "The engine guesses the language of each recording. Short ones can be guessed wrong.";

const DEFAULT_VALUE = "default";
const toValue = (language: DictationLanguage | null): string => language ?? DEFAULT_VALUE;
const fromValue = (value: string): DictationLanguage | null =>
  value === DEFAULT_VALUE ? null : (value as DictationLanguage);

/** The organization default (by name), every Whisper language by name, then "Detect automatically". */
export function languageItems(my: Pick<MyDictation, "orgDefaultLanguage">, locale: string) {
  return [
    {
      value: DEFAULT_VALUE,
      label: `Organization default (${dictationLanguageName(my.orgDefaultLanguage, locale)})`,
    },
    ...dictationLanguageOptions(locale).map((l) => ({ value: l.code as string, label: l.name })),
    { value: "auto", label: "Detect automatically" },
  ];
}

/**
 * The form (markup, testable in node): one select that saves at once with "Saved"; a refused save puts the previous
 * choice back and shows the API's sentence. Under it, whether the organization has an engine and today's minutes.
 */
export function DictationLanguageForm({
  my,
  locale,
  saving,
  onChange,
}: {
  my: MyDictation;
  locale: string;
  saving: boolean;
  onChange: (language: DictationLanguage | null) => Promise<MyDictation>;
}) {
  const [value, setValue] = useState(() => toValue(my.language));
  const [base, setBase] = useState(my);
  // A saved answer (this save, another tab) is the truth once it arrives.
  if (my !== base) {
    setBase(my);
    setValue(toValue(my.language));
  }
  const items = useMemo(() => languageItems(my, locale), [my, locale]);

  async function change(next: string) {
    if (next === value) return;
    const previous = value;
    setValue(next);
    try {
      await onChange(fromValue(next));
      toast.success("Saved");
    } catch (err) {
      setValue(previous);
      toast.error("Couldn't save your dictation language", { description: errorMessage(err) });
    }
  }

  return (
    <div className="grid gap-4 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <SelectField
        label="Language"
        testId="dictation-language"
        items={items}
        value={value}
        onChange={(v) => void change(v)}
        disabled={saving}
        hint={value === "auto" ? AUTO_HINT : undefined}
      >
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} className="max-md:min-h-11">
            {item.label}
          </SelectItem>
        ))}
      </SelectField>
      {my.available ? (
        <p data-testid="dictation-used-today" className="text-[13px] text-muted-foreground">
          {usedTodayLine(my)}
        </p>
      ) : my.engine !== null ? null : (
        <p
          data-testid="dictation-language-not-configured"
          className="rounded-lg border border-dashed px-3 py-2 text-[13px] text-muted-foreground"
        >
          {DICTATION_ERRORS.dictation_not_configured.message}
        </p>
      )}
    </div>
  );
}
