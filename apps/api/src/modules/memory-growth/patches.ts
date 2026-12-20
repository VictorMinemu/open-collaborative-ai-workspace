import { randomUUID } from "node:crypto";
import {
  detectSensitive,
  GROWTH_LIMITS,
  GrowthJournal,
  GrowthPatch,
  Id,
  MEMORY_LIMITS,
  MemoryPath,
  memoryPathKey,
} from "@ocw/contracts";
import { type EntryAnchor, entryAnchors, type GrowthTarget, plainEntry } from "./anchors";
import { changedOriginalBytes, type RemovalBudget, spendRemoval } from "./removal-budget";

type Entry = { target: GrowthTarget; anchor: EntryAnchor };
type Edit = { start: number; end: number; value: string };
type Change = {
  target: GrowthTarget;
  content: string;
  beforeBytes: number;
  afterBytes: number;
  removedBytes: number;
};
type Result =
  | { ok: true; changes: Change[]; budget: RemovalBudget | undefined }
  | { ok: false; reason: "source_changed" | "invalid_output" | "unsafe" | "limit" };

function validTarget(target: GrowthTarget) {
  const path = memoryPathKey(target.path);
  if (
    !/^t[1-9]\d{0,2}$/u.test(target.id) ||
    !MemoryPath.safeParse(target.path).success ||
    (target.fileId === null ? target.version !== 0 || target.content !== "" : target.version <= 0)
  )
    return false;
  if (target.kind === "main")
    return path === "memory.md" && Buffer.byteLength(target.content) <= MEMORY_LIMITS.turnFileBytes;
  if (target.kind === "person")
    return Id.safeParse(target.personId).success && path === `people/${target.personId}.md`;
  return (
    target.kind === "topic" &&
    path.startsWith("topics/") &&
    !path.endsWith("/index.md") &&
    !path.startsWith("topics/weekly-log-")
  );
}

const newline = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** The model may select handles. Only this compiler resolves them to offsets in an authorized snapshot. */
export function compileGrowthPatches(input: {
  targets: GrowthTarget[];
  operations: unknown[];
  sources: string[];
  budget?: RemovalBudget;
}): Result {
  const invalid = { ok: false, reason: "invalid_output" } as const;
  const limit = { ok: false, reason: "limit" } as const;
  if (input.operations.length > GROWTH_LIMITS.operations) return limit;
  const entries = new Map<string, Entry>(),
    targets = new Map<string, GrowthTarget>();
  const unique = new Set<string>();
  const sources = new Set(input.sources);
  for (const target of input.targets) {
    const key = target.fileId ?? `${target.scopeId}/${memoryPathKey(target.path)}`;
    if (!validTarget(target) || targets.has(target.id) || unique.has(key)) return invalid;
    targets.set(target.id, target);
    unique.add(key);
    const live = new Map(entryAnchors(target.content, target.version).map((a) => [a.start, a]));
    for (const anchor of target.entries) {
      const check = live.get(anchor.start);
      if (
        !check ||
        check.version !== anchor.version ||
        check.text !== anchor.text ||
        check.end !== anchor.end ||
        check.textStart !== anchor.textStart ||
        check.textEnd !== anchor.textEnd ||
        entries.has(anchor.id)
      )
        return { ok: false, reason: "source_changed" };
      live.delete(anchor.start);
      entries.set(anchor.id, { anchor, target });
    }
  }
  const plans = new Map<GrowthTarget, { edits: Edit[]; add: string[]; removed: number }>();
  let budget = input.budget;
  const touched = new Set<string>();
  for (const raw of input.operations) {
    const parsed = GrowthPatch.safeParse(raw);
    if (!parsed.success || parsed.data.sources.some((id) => !sources.has(id))) return invalid;
    const op = parsed.data;
    const link = op.op === "add" ? null : entries.get(op.entry);
    const target = op.op === "add" ? targets.get(op.target) : link?.target;
    if (!target) return invalid;
    const file = target.fileId ?? `${target.scopeId}/${memoryPathKey(target.path)}`;
    const plan = plans.get(target) ?? { edits: [], add: [], removed: 0 };
    if (op.op !== "retire" && !plainEntry(op.text)) return { ok: false, reason: "unsafe" };
    let removed = 0,
      added = 0;
    if (op.op === "add") {
      if (plan.add.includes(op.text) || target.entries.some((e) => e.text === op.text)) return invalid;
      const eol = newline(target.content);
      const join = plan.add.length === 0 && target.content && !target.content.endsWith("\n") ? eol : "";
      added = Buffer.byteLength(`${join}- ${op.text}${eol}`);
      plan.add.push(op.text);
    } else {
      if (!link || touched.has(op.entry)) return invalid;
      touched.add(op.entry);
      const a = link.anchor;
      if (op.op === "retire") {
        removed = Buffer.byteLength(target.content.slice(a.start, a.end));
        plan.edits.push({ start: a.start, end: a.end, value: "" });
      } else {
        if (a.text === op.text) return invalid;
        removed = changedOriginalBytes(a.text, op.text);
        added = changedOriginalBytes(op.text, a.text);
        plan.edits.push({ start: a.textStart, end: a.textEnd, value: op.text });
      }
    }
    const next = spendRemoval(budget, {
      file,
      baseline: Buffer.byteLength(target.content),
      removed,
      added,
      retire: op.op === "retire",
    });
    if (!next) return limit;
    budget = next;
    plan.removed += removed;
    plans.set(target, plan);
  }
  const changes: Change[] = [];
  for (const [target, plan] of plans) {
    let content = target.content;
    for (const edit of plan.edits.sort((a, b) => b.start - a.start))
      content = content.slice(0, edit.start) + edit.value + content.slice(edit.end);
    const eol = newline(target.content);
    for (const line of plan.add) content += `${content && !content.endsWith("\n") ? eol : ""}- ${line}${eol}`;
    const afterBytes = Buffer.byteLength(content);
    if (afterBytes > MEMORY_LIMITS.fileBytes) return limit;
    if (content === target.content || detectSensitive(content).findings.length)
      return { ok: false, reason: "unsafe" };
    changes.push({
      target,
      content,
      beforeBytes: Buffer.byteLength(target.content),
      afterBytes,
      removedBytes: plan.removed,
    });
  }
  return { ok: true, changes, budget };
}

export function isoWeek(at: Date): string {
  const thursday = new Date(at.toISOString().slice(0, 10));
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / 604800000) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function planJournal(
  content: string,
  at: Date,
  text: string,
): { content: string; archive?: { path: string; content: string } } {
  if (!GrowthJournal.safeParse(text).success || !plainEntry(text) || detectSensitive(content).findings.length)
    throw new Error("Unsafe journal change");
  const date = at.toISOString().slice(0, 10);
  const heading = `## ${isoWeek(at)}`;
  const eol = newline(content);
  const item = `- ${date} · ${text}${eol}`;
  const fresh = `${heading}${eol}${item}`;
  const old = content.split(/\r?\n/u);
  const index = old.indexOf(heading);
  if (index >= 0 && old.lastIndexOf(heading) !== index) throw new Error("Ambiguous journal heading");
  const join = content && !content.endsWith("\n") ? eol : "";
  const next = content + join + (index < 0 ? fresh : item);
  if (Buffer.byteLength(next) <= MEMORY_LIMITS.fileBytes) return { content: next };
  return { content: fresh, archive: { path: `topics/weekly-log-${date}-${randomUUID()}.md`, content } };
}
