import { AGENT_CARD_FIELDS_MAX } from "@ocw/contracts";

/** One setting, or one thing with settings, in words. `key` is its stable identity; the label may change. */
export interface SettingsFact {
  key: string;
  label: string;
  /** Named values; an empty one reads "none". A value that is only a name also carries what it stands for. */
  parts: readonly SettingsPart[];
  /** A list shown as what was added and removed (the holidays of a calendar). */
  items?: readonly string[];
  /** The order of `items` is part of the setting. */
  ordered?: boolean;
}
/**
 * A value moved when its `id` did (the value itself, without one), because names are not identities. `key` says which
 * part it is when the part's own name can change or repeat (a group's allowance).
 */
export type SettingsPart = readonly [name: string, value: string, id?: string | null, key?: string];
export interface ReviewRow {
  label: string;
  value: string;
}

const LABEL_MAX = 60;
/** Under the card's 500, so a row never loses its end. */
const VALUE_MAX = 480;
/** A longer label may lose its end to the row's " (12/12)", so the row says it in full. */
const LABEL_SAFE = LABEL_MAX - 8;
const NAME = "Name";
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Segments packed into rows; a segment longer than a row is split, never cut short. */
function pack(label: string, segments: readonly string[]): ReviewRow[] {
  const values: string[] = [];
  for (const segment of segments) {
    const last = values.at(-1);
    if (last !== undefined && last.length + 3 + segment.length <= VALUE_MAX) {
      values[values.length - 1] = `${last} · ${segment}`;
      continue;
    }
    for (let at = 0; at < segment.length; at += VALUE_MAX) values.push(segment.slice(at, at + VALUE_MAX));
  }
  return values.map((value, i) => {
    const suffix = values.length > 1 ? ` (${i + 1}/${values.length})` : "";
    return { label: clip(label, LABEL_MAX - suffix.length) + suffix, value };
  });
}

/** Names by id, where a name several share is numbered from the oldest, so a row never says one thing for two. */
export function distinctNames(list: readonly { id: string; name: string }[]): Map<string, string> {
  const seen = new Map<string, number>();
  return new Map(
    [...list]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, name }) => {
        const n = (seen.get(name) ?? 0) + 1;
        seen.set(name, n);
        return [id, n === 1 ? name : `${name} (${n})`];
      }),
  );
}

/** Whether the list is more than the old one with items dropped and new ones at its end. */
function reordered(before: readonly string[], after: readonly string[]): boolean {
  const kept = before.filter((item) => after.includes(item));
  return kept.some((item, i) => after[i] !== item);
}

const inFull = (label: string, segments: string[]) =>
  label.length > LABEL_SAFE ? [...segments, `In full: ${label}`] : segments;

/** What changed between two readings of the same settings, one row per thing. Empty = nothing changed. */
export function reviewRows(before: readonly SettingsFact[], after: readonly SettingsFact[]): ReviewRow[] {
  const rows: ReviewRow[] = [];
  const old = new Map(before.map((fact) => [fact.key, fact]));
  for (const fact of after) {
    const was = old.get(fact.key);
    old.delete(fact.key);
    const values = new Map(was?.parts.map((part) => [part[3] ?? part[0], part]));
    const segments: string[] = was ? [] : ["New"];
    for (const [name, value, id = value, key = name] of fact.parts) {
      if (was) {
        const [, from = "", fromId = from] = values.get(key) ?? [];
        if ((fromId ?? "") === (id ?? "")) continue;
        const to = from === value && value ? `a different one, also called ${value}` : value || "none";
        segments.push(`${name}: ${from || "none"} → ${to}`);
      } else if (value && name !== NAME) segments.push(`${name}: ${value}`);
    }
    const listed = new Set(was?.items);
    const lists = new Set(fact.items);
    for (const item of lists) if (!listed.has(item)) segments.push(`+ ${item}`);
    for (const item of listed) if (!lists.has(item)) segments.push(`Remove ${item}`);
    if (was && fact.ordered && reordered([...listed], [...lists]))
      segments.push(`Order: ${[...lists].join(", ")}`);
    if (segments.length > 0) rows.push(...pack(fact.label, inFull(fact.label, segments)));
  }
  for (const gone of old.values()) rows.push(...pack(gone.label, inFull(gone.label, ["Removed"])));
  return rows;
}

/** Whether one card can show every row. A change that does not fit is split by the agent, never summarized. */
export const fitsOneCard = (rows: readonly ReviewRow[]) => rows.length <= AGENT_CARD_FIELDS_MAX;
