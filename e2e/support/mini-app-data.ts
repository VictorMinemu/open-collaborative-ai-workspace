import type { Page } from "@playwright/test";
import { EventTypes, MiniAppChanged, ServerFrame } from "../../packages/contracts/src/realtime";

// Independent reader for the app's export dialect. A strict suffix and a
// constant record width prevent a truncated last row passing the check.
export function parseAppCsv(text: string) {
  const cell = /"((?:[^"]|"")*)"(\r\n|,)/uy;
  const rows: string[][] = [];
  let row: string[] = [];
  while (cell.lastIndex < text.length) {
    const next = cell.exec(text);
    if (!next) throw new Error("Expected a quoted cell.");
    row.push(next[1]!.replaceAll('""', '"'));
    if (next[2] === "\r\n") {
      if (rows[0] && row.length !== rows[0].length) throw new Error("Export width changed.");
      rows.push(row);
      row = [];
    }
  }
  if (!rows.length || row.length) throw new Error("Truncated CSV export.");
  return rows;
}

export type SeenAppEvent = { topic: string; type: string; seq: number; data: unknown };
export function appSequence(events: readonly SeenAppEvent[], mountId: string) {
  const sequence: number[] = [];
  for (const frame of events) {
    if (frame.topic !== "map:" + mountId) continue;
    const change = MiniAppChanged.safeParse(frame.data);
    if (
      frame.type !== EventTypes.miniAppChanged ||
      frame.seq !== sequence.length + 1 ||
      !change.success ||
      change.data.kind !== "refresh"
    )
      throw new Error("Non-contiguous or non-minimal app stream.");
    sequence.push(frame.seq);
  }
  return sequence;
}

export function watchMount(page: Page) {
  const events: SeenAppEvent[] = [];
  page.on("websocket", (ws) =>
    ws.on("framereceived", ({ payload }) => {
      let raw: unknown;
      try {
        raw = JSON.parse(payload.toString());
      } catch {
        return;
      }
      const frame = ServerFrame.safeParse(raw);
      if (frame.success && frame.data.op === "ev" && frame.data.topic.startsWith("map:")) {
        const { topic, type, seq, data } = frame.data;
        // Keep the verdict only. An unexpected field is never copied into evidence.
        const change = MiniAppChanged.safeParse(data);
        events.push({ topic, type, seq, data: change.success ? change.data : null });
      }
    }),
  );
  return (mountId: string) => appSequence(events, mountId);
}
