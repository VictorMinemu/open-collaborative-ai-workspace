import {
  PERSONAL_EXPORT_LIMITS as limits,
  type PersonalExportExclusion,
  portablePath,
  ReviewLabel,
} from "@ocw/contracts";
import type { OwnedEntry, OwnedSource } from "../../lib/export-origin";
import type { ObjectStorage } from "../artifact";
import { inspectExportEntry, privateTextIssue } from "./inspection";

export async function* documentStream(
  storage: ObjectStorage,
  entry: OwnedEntry,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  signal.throwIfAborted();
  if (entry.location.kind === "inline") {
    yield entry.location.content;
    return;
  }
  const stream = await storage.stream(entry.location.key, signal);
  const close = () => {
    stream.destroy();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of stream) {
      signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array)) throw new Error("Private document unavailable");
      yield chunk;
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", close);
    stream.destroy();
  }
}
export type DocumentCheck =
  | { eligible: true; bytes: number }
  | { eligible: false; reason: PersonalExportExclusion };

/** All files of a skill must pass together. An unsupported file or unsafe
 * label is an exclusion at selection. A store failure is never an exclusion. */
export async function inspectSource(
  storage: ObjectStorage,
  source: OwnedSource,
  signal: AbortSignal,
): Promise<DocumentCheck> {
  const issue = privateTextIssue(source.label);
  if (issue) return { eligible: false, reason: issue };
  if (
    !ReviewLabel.safeParse(source.label).success ||
    (source.sourceKind === "memory" && !portablePath(source.label))
  )
    return { eligible: false, reason: "unsupported" };
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of source.entries) {
    if (file.bytes > limits.itemBytes) throw new RangeError("Document too large");
    const key = file.name.normalize("NFC").toLowerCase();
    if (seen.has(key)) return { eligible: false, reason: "unsupported" };
    seen.add(key);
    const result = await inspectExportEntry(
      { ...file, open: (s) => documentStream(storage, file, s) },
      signal,
    );
    if (!result.eligible) return result;
    if (
      (source.sourceKind === "memory" && result.extension !== "md") ||
      (source.sourceKind === "task" && result.extension !== "json") ||
      (source.sourceKind === "skill" && !file.name.endsWith(`.${result.extension}`))
    )
      return { eligible: false, reason: "unsupported" };
    bytes += file.bytes;
  }
  return { eligible: true, bytes };
}
