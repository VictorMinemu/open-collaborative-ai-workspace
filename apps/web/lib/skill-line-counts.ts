import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";

/**
 * Save version's `+N −M` (UI-SPEC § 2.5). Its own module because it needs CodeMirror's line diff: `skills-queries` is on
 * the eager reader path (through `text-file-adapter`), so it loads this file with `import()` only when Save version
 * counts lines, and reading a file never pulls the editor bundle.
 */

/** The lines a change spans on one side of a chunk (`from` = `to`: none). */
function chunkLines(doc: Text, from: number, to: number): number {
  if (to <= from) return 0;
  return doc.lineAt(Math.min(to - 1, doc.length)).number - doc.lineAt(from).number + 1;
}

/**
 * The `+N −M` of a modified text file: whole lines, a changed line counting once on each side, through the same line
 * diff the merge views use.
 */
export function textLineCounts(before: string, after: string): { added: number; removed: number } {
  const a = Text.of(before.split("\n"));
  const b = Text.of(after.split("\n"));
  let added = 0;
  let removed = 0;
  for (const c of Chunk.build(a, b)) {
    removed += chunkLines(a, c.fromA, c.toA);
    added += chunkLines(b, c.fromB, c.toB);
  }
  return { added, removed };
}
