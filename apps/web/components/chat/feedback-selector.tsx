"use client";
import type { FeedbackChoice, FeedbackSelection } from "@/lib/growth-input";

interface Props {
  choices: readonly FeedbackChoice[];
  selected: FeedbackSelection | null;
  onChange: (next: FeedbackSelection | null) => void;
}
const control =
  "min-h-11 min-w-0 max-w-full truncate rounded-md border bg-background px-2 py-1 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export function FeedbackSelector({ choices, selected, onChange }: Props) {
  if (!choices.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 pb-1.5">
      <select
        className={control}
        aria-label="Feedback on a skill"
        value={selected?.id ?? ""}
        onChange={(event) => {
          const choice = choices.find((c) => c.id === event.target.value);
          onChange(choice ? { ...choice, kind: "correction" } : null);
        }}
      >
        <option value="">Feedback on a skill</option>
        {choices.map((choice, index) => (
          <option key={choice.id} value={choice.id}>
            {choice.title} · {choice.version}
            {choices.filter((x) => x.title === choice.title && x.version === choice.version).length > 1
              ? ` · ${index === 0 ? "latest" : `#${index + 1}`}`
              : ""}
          </option>
        ))}
      </select>
      {selected ? (
        <select
          className={control}
          aria-label="Feedback type"
          value={selected.kind}
          onChange={(event) =>
            onChange({
              ...selected,
              kind: event.target.value === "instruction" ? "instruction" : "correction",
            })
          }
        >
          <option value="correction">Correction</option>
          <option value="instruction">Always do this</option>
        </select>
      ) : null}
    </div>
  );
}
