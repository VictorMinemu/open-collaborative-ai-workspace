"use client";

import { FoldVertical, Lock, Puzzle } from "lucide-react";
import { useEffect, useRef } from "react";
import { type SlashMatch, type SlashSkillScope, slashGroup } from "@/lib/slash-commands";
import { cn } from "@/lib/utils";

/**
 * 07.26 (D-11, D-35, UI-SPEC § 3) and 07.27 (D-31, D-32, UI-SPEC § 11.2, § 11.4, § 5.2): the `/` listbox above the
 * composer, in the mention suggestions' frame (`MentionSuggestions` in composer.tsx; its heading markup is copied
 * because composer.tsx does not export it). `id` is the listbox id the textarea names in `aria-controls`; each row's DOM
 * id is `${id}-${command}` (commands) or `${id}-skill-${name}` (skills) for `aria-activedescendant`. Mouse-down on a row
 * never blurs the field.
 *
 * Commands only, it is the 07.26 menu. With skill rows it holds two groups under sticky headings ("Commands",
 * "Skills"), each option naming its group in `aria-describedby`. A disabled row (`/compact` while a turn runs) shows its
 * reason and does nothing. `skillsOffHint` (an AI chat with Skills off) adds one hint row that is not an option.
 */

/** The scope word at the end of a skill row (UI-SPEC § 11.2; the short form of `scopeWords` in skills-model.ts). */
const SCOPE_WORD: Readonly<Record<SlashSkillScope, string>> = {
  personal: "Personal",
  team: "Team",
  company: "Company",
  project: "Project",
  builtin: "Built in",
  // 07.45 (D-20): a catalog skill, published by OCW.
  ocw: "Tandem",
};

const SKILLS_OFF_HINT = "Turn on Skills in Tools to use them here.";

const HEADING =
  "px-2.5 pt-1.5 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wider sticky top-0 z-10 bg-popover";

const rowId = (id: string, m: SlashMatch) =>
  m.command === "skill" ? `${id}-skill-${m.skill?.name ?? m.name.slice(1)}` : `${id}-${m.command}`;

/** What `aria-describedby` says of a row when both groups show: "Command", or "Skill, company, required". */
function groupWords(m: SlashMatch): string {
  if (m.command !== "skill" || !m.skill) return "Command";
  const scope = SCOPE_WORD[m.skill.scope].toLowerCase();
  return m.skill.required ? `Skill, ${scope}, required` : `Skill, ${scope}`;
}

export function SlashCommandMenu({
  id,
  matches,
  active,
  onPick,
  onHover,
  skillsOffHint = false,
}: {
  id: string;
  matches: readonly SlashMatch[];
  active: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
  /** An AI chat with Skills off whose person has skills: one hint row instead of the Skills group. */
  skillsOffHint?: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const activeId = matches[active] ? rowId(id, matches[active]) : null;

  // Keep the active row visible while the list scrolls (↑/↓ wrap across both groups).
  useEffect(() => {
    if (!activeId) return;
    const el = document.getElementById(activeId);
    if (el && listRef.current?.contains(el)) el.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  if (matches.length === 0 && !skillsOffHint) return null;
  const commands = matches.filter((m) => slashGroup(m) === "commands");
  const skills = matches.filter((m) => slashGroup(m) === "skills");
  const grouped = skills.length > 0 || skillsOffHint;
  const label =
    skills.length > 0
      ? "Commands and skills"
      : skillsOffHint && commands.length === 0
        ? "Skills"
        : "Commands";

  const row = (m: SlashMatch) => {
    const i = matches.indexOf(m);
    const domId = rowId(id, m);
    const disabled = m.disabled === true;
    return (
      <button
        key={domId}
        id={domId}
        type="button"
        role="option"
        aria-selected={i === active}
        aria-disabled={disabled ? true : undefined}
        aria-describedby={grouped ? `${domId}-group` : undefined}
        data-testid="slash-option"
        data-command={m.command}
        data-skill={m.skill?.name}
        data-disabled={disabled ? "" : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => onHover(i)}
        onClick={() => {
          if (!disabled) onPick(i);
        }}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none max-md:min-h-11",
          i === active ? "bg-accent text-accent-foreground" : "",
          disabled ? "cursor-default" : "",
        )}
      >
        <span
          aria-hidden
          className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted font-semibold text-[13px] text-muted-foreground"
        >
          {m.command === "compact" ? (
            <FoldVertical className="size-3.5" />
          ) : m.command === "skill" ? (
            <Puzzle className="size-3.5" />
          ) : (
            "/"
          )}
        </span>
        {disabled ? (
          <span className="flex min-w-0 flex-col">
            <span className="flex min-w-0 items-center gap-2.5 opacity-60">
              <span className="shrink-0 font-semibold text-[13px]">{m.name}</span>
              <span className="min-w-0 truncate text-muted-foreground text-xs">{m.description}</span>
            </span>
            <span className="text-muted-foreground text-xs">{m.reason}</span>
          </span>
        ) : (
          <>
            <span className="shrink-0 font-semibold text-[13px]">{m.name}</span>
            {m.alias ? <span className="shrink-0 text-muted-foreground text-xs">{m.alias}</span> : null}
            <span className="min-w-0 truncate text-muted-foreground text-xs">{m.description}</span>
          </>
        )}
        {m.skill ? (
          <span className="ml-auto flex shrink-0 items-center gap-1 pl-2 text-muted-foreground text-xs">
            <span>{SCOPE_WORD[m.skill.scope]}</span>
            {m.skill.required ? (
              <>
                <Lock aria-hidden className="size-3" />
                <span className="sr-only">required</span>
              </>
            ) : null}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={label}
      data-testid="slash-menu"
      className="absolute inset-x-0 bottom-full z-30 mb-2 max-h-80 overflow-y-auto overflow-x-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-xl shadow-black/5 dark:shadow-black/40"
    >
      {commands.length > 0 ? (
        <>
          <p role={grouped ? "presentation" : undefined} className={HEADING}>
            Commands
          </p>
          {commands.map(row)}
        </>
      ) : null}
      {skills.length > 0 || skillsOffHint ? (
        <>
          <p role="presentation" className={HEADING}>
            Skills
          </p>
          {skills.length > 0 ? (
            skills.map(row)
          ) : (
            <p
              data-testid="slash-skills-off"
              className="flex items-center px-2 py-1.5 text-muted-foreground text-xs max-md:min-h-11"
            >
              {SKILLS_OFF_HINT}
            </p>
          )}
        </>
      ) : null}
      {grouped && matches.length > 0 ? (
        <div hidden>
          {matches.map((m) => (
            <span key={rowId(id, m)} id={`${rowId(id, m)}-group`}>
              {groupWords(m)}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
