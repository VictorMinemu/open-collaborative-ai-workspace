"use client";

import {
  ACCENT_PATTERN,
  ACCENT_PRESETS,
  APP_ACCENT,
  type AppearanceChoice,
  type AppearanceUpdate,
  accentPalette,
  type ResolvedAppearance,
} from "@ocw/contracts";
import { Check, RotateCcw } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { AccentSample, ChatSample, ThemeSample } from "./samples";

/**
 * The six choices of ADR-0163, for a person and for a company. Each group shows what is on now: the value chosen here,
 * else the one it falls back to; a value chosen here can be given back with one button.
 */

type Key = keyof AppearanceChoice;

interface FormProps {
  value: AppearanceChoice;
  /** What each value is while nothing is chosen here. */
  fallback: ResolvedAppearance;
  /** The button that gives a value back ("Use company default"). */
  resetLabel: string;
  onChange: (change: AppearanceUpdate) => void;
}

const THEMES = [
  ["light", "Light"],
  ["dark", "Dark"],
  ["system", "System"],
] as const;

const FONTS = [
  ["geist", "Geist", "The app's own", '"Geist Variable", sans-serif'],
  ["inter", "Inter", "Neutral and compact", '"Inter Variable", sans-serif'],
  [
    "atkinson",
    "Atkinson Hyperlegible",
    "Made for low vision",
    '"Atkinson Hyperlegible Next Variable", sans-serif',
  ],
  ["nunito", "Nunito", "Round and friendly", '"Nunito Variable", sans-serif'],
  ["source_serif", "Source Serif", "Like a book", '"Source Serif 4 Variable", serif'],
  ["system", "This device's font", "San Francisco, Segoe UI…", "system-ui, sans-serif"],
] as const;

const SIZES = [
  ["small", "Small", "15px"],
  ["default", "Default", "17px"],
  ["large", "Large", "20px"],
  ["extra_large", "Extra large", "23px"],
] as const;

const CHATS = [
  ["standard", "Standard", "Channels in one column; your prompts to an agent on the right"],
  ["column", "One column", "Everyone on the left"],
  ["column_bubbles", "One column, bubbles", "Everyone on the left, each message in a bubble"],
  ["sides", "Two sides", "Your messages on the right"],
  ["sides_bubbles", "Two sides, bubbles", "Like a messaging app"],
] as const;

const CLOCKS = [
  ["auto", "Automatic", "Each place keeps its usual one"],
  ["h24", "24 hours", "17:30"],
  ["h12", "12 hours", "5:30 PM"],
] as const;

export function AppearanceForm({ value, fallback, resetLabel, onChange }: FormProps) {
  const group = (key: Key) => ({
    chosen: value[key] !== null,
    resetLabel,
    onReset: () => onChange({ [key]: null }),
  });
  const now = <K extends Key>(key: K) => value[key] ?? fallback[key];
  return (
    <>
      <Group title="Theme" name="theme" {...group("theme")}>
        <Options className="grid-cols-3">
          {THEMES.map(([id, label]) => (
            <Option
              key={id}
              name="theme"
              value={id}
              checked={now("theme") === id}
              onPick={() => onChange({ theme: id })}
              label={label}
              sample={<ThemeSample theme={id} />}
            />
          ))}
        </Options>
      </Group>

      <Group
        title="Accent color"
        name="accent"
        description="Buttons, links and highlights. Text on it always stays readable."
        {...group("accent")}
      >
        <AccentPicker value={now("accent") ?? APP_ACCENT} onPick={(accent) => onChange({ accent })} />
      </Group>

      <Group title="Font" name="font" {...group("font")}>
        <Options className="grid-cols-2 sm:grid-cols-3">
          {FONTS.map(([id, label, hint, family]) => (
            <Option
              key={id}
              name="font"
              value={id}
              checked={now("font") === id}
              onPick={() => onChange({ font: id })}
              label={<span style={{ fontFamily: family }}>{label}</span>}
              hint={hint}
            />
          ))}
        </Options>
      </Group>

      <Group title="Text size" name="textSize" {...group("textSize")}>
        <Options className="grid-cols-2 sm:grid-cols-4">
          {SIZES.map(([id, label, size]) => (
            <Option
              key={id}
              name="textSize"
              value={id}
              checked={now("textSize") === id}
              onPick={() => onChange({ textSize: id })}
              label={label}
              sample={
                <span aria-hidden className="flex h-10 items-center font-medium" style={{ fontSize: size }}>
                  Aa
                </span>
              }
            />
          ))}
        </Options>
      </Group>

      <Group title="Messages" name="chatStyle" {...group("chatStyle")}>
        <Options className="grid-cols-2 sm:grid-cols-3">
          {CHATS.map(([id, label, hint]) => (
            <Option
              key={id}
              name="chatStyle"
              value={id}
              checked={now("chatStyle") === id}
              onPick={() => onChange({ chatStyle: id })}
              label={label}
              hint={hint}
              sample={<ChatSample style={id} />}
            />
          ))}
        </Options>
      </Group>

      <Group title="Time" name="clock" {...group("clock")}>
        <Options className="grid-cols-1 sm:grid-cols-3">
          {CLOCKS.map(([id, label, hint]) => (
            <Option
              key={id}
              name="clock"
              value={id}
              checked={now("clock") === id}
              onPick={() => onChange({ clock: id })}
              label={label}
              hint={hint}
            />
          ))}
        </Options>
      </Group>
    </>
  );
}

function Group({
  title,
  name,
  description,
  chosen,
  resetLabel,
  onReset,
  children,
}: {
  title: string;
  name: Key;
  description?: string;
  chosen: boolean;
  resetLabel: string;
  onReset: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div
      role="radiogroup"
      aria-labelledby={id}
      data-testid={`appearance-${name}`}
      data-chosen={chosen}
      className="grid gap-3"
    >
      <div className="flex min-h-8 items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id={id} className="font-semibold text-[15px] tracking-tight">
            {title}
          </h2>
          {description ? <p className="mt-0.5 text-muted-foreground text-sm">{description}</p> : null}
        </div>
        {chosen ? (
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2 text-muted-foreground max-sm:h-11"
            aria-label={`${title}: ${resetLabel.toLowerCase()}`}
            data-testid={`appearance-${name}-reset`}
            onClick={onReset}
          >
            <RotateCcw /> {resetLabel}
          </Button>
        ) : null}
      </div>
      {children}
    </div>
  );
}

const Options = ({ className, children }: { className: string; children: ReactNode }) => (
  <div className={cn("grid gap-2 sm:gap-2.5", className)}>{children}</div>
);

/** One choice: a native radio (arrows, one tab stop, announced) drawn as a card. */
function Option({
  name,
  value,
  checked,
  onPick,
  label,
  hint,
  sample,
}: {
  name: Key;
  value: string;
  checked: boolean;
  onPick: () => void;
  label: ReactNode;
  hint?: string;
  sample?: ReactNode;
}) {
  const id = useId();
  return (
    <label
      className={cn(
        "relative flex min-h-11 min-w-0 cursor-pointer flex-col rounded-xl border bg-card p-3 transition-colors hover:border-foreground/25",
        "has-focus-visible:ring-[3px] has-focus-visible:ring-ring/40",
        "has-checked:border-primary has-checked:bg-primary/5 has-checked:ring-1 has-checked:ring-primary",
      )}
    >
      <input
        type="radio"
        name={`appearance-${name}`}
        value={value}
        checked={checked}
        onChange={onPick}
        aria-describedby={hint ? id : undefined}
        data-testid={`appearance-${name}-${value}`}
        className="sr-only"
      />
      {sample ? <span className="mb-2.5 block">{sample}</span> : null}
      <span className="flex items-start gap-1.5">
        <span className="min-w-0 flex-1 text-pretty font-medium text-sm leading-5">{label}</span>
        {checked ? <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" /> : null}
      </span>
      {hint ? (
        <span id={id} className="mt-0.5 text-pretty text-muted-foreground text-xs leading-snug">
          {hint}
        </span>
      ) : null}
    </label>
  );
}

function AccentPicker({ value, onPick }: { value: string; onPick: (accent: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const typed = draft.trim().toLowerCase();
  const color = ACCENT_PATTERN.test(typed) ? typed : null;
  const shown = color ?? value;
  const { adjusted } = accentPalette(shown);
  const modes = [adjusted.light ? "light" : null, adjusted.dark ? "dark" : null].filter(Boolean);
  return (
    <div className="grid gap-4 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap gap-1 sm:gap-1.5">
        {ACCENT_PRESETS.map((p) => (
          <label
            key={p.id}
            title={p.label}
            className="flex size-11 cursor-pointer items-center justify-center rounded-full has-focus-visible:ring-[3px] has-focus-visible:ring-ring/40 sm:size-9"
          >
            <input
              type="radio"
              name="appearance-accent"
              value={p.value}
              aria-label={p.label}
              checked={value === p.value}
              onChange={() => onPick(p.value)}
              data-testid={`appearance-accent-${p.id}`}
              className="peer sr-only"
            />
            <span
              aria-hidden
              style={{ backgroundColor: p.value }}
              className="flex size-7 items-center justify-center rounded-full text-white ring-offset-2 ring-offset-card peer-checked:ring-2 peer-checked:ring-foreground/70"
            >
              {value === p.value ? <Check className="size-4" /> : null}
            </span>
          </label>
        ))}
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (color) onPick(color);
        }}
      >
        <label htmlFor={`${id}-hex`} className="mr-1 text-sm">
          Your own color
        </label>
        <input
          type="color"
          aria-label="Choose a color"
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          className="h-11 w-12 cursor-pointer rounded-md border bg-transparent p-1 sm:h-9"
        />
        <Input
          id={`${id}-hex`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          aria-invalid={!color}
          aria-describedby={`${id}-note`}
          data-testid="appearance-accent-hex"
          className="h-11 w-28 font-mono sm:h-9"
        />
        <Button
          type="submit"
          variant="outline"
          className="h-11 sm:h-9"
          disabled={!color || color === value}
          data-testid="appearance-accent-apply"
        >
          Use this color
        </Button>
      </form>
      <div className="grid grid-cols-2 gap-2">
        <AccentSample accent={shown} mode="light" />
        <AccentSample accent={shown} mode="dark" />
      </div>
      <p id={`${id}-note`} role="status" className="min-h-4 text-muted-foreground text-xs">
        {!color
          ? "Write it like #2563eb."
          : shown === APP_ACCENT
            ? "The app's own color."
            : modes.length > 0
              ? `Buttons use a slightly different shade in ${modes.join(" and ")} mode so everyone can read them.`
              : "Readable as it is in light and dark mode."}
      </p>
    </div>
  );
}
