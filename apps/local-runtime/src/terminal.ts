import { randomUUID } from "node:crypto";
import {
  CommandOutput,
  type RuntimeId,
  type SessionEvent,
  scrubHostPaths,
  TERMINAL_CHUNK_BYTES,
  TERMINAL_COMMAND_BYTES,
} from "@ocw/contracts";
import { sanitizeString } from "./sanitize.js";

/** A fresh opaque association in a single mapper's current turn. Neither a provider
 * identifier, a path nor the text of the command contributes to the public ID. */
export function observedCommand(origin: RuntimeId): Extract<SessionEvent, { type: "command.started" }> {
  return { type: "command.started", commandId: randomUUID(), origin, summary: "Command started" };
}

type Result =
  | { origin: "codex"; combined: string }
  | { origin: "claude-code"; stdout: string; stderr: string };

/** Only completed, labeled results are supported by the pinned adapters. Sanitize
 * the whole result before splitting, never a string truncated at a token boundary.
 * Offsets are per stream, while the byte budget applies to the command as a whole. */
export function terminalChunks(commandId: string, result: Result): CommandOutput[] {
  const streams: [CommandOutput["stream"], string][] =
    result.origin === "codex"
      ? [["combined", result.combined]]
      : [
          ["stdout", result.stdout],
          ["stderr", result.stderr],
        ];
  const chunks: CommandOutput[] = [];
  let remaining = TERMINAL_COMMAND_BYTES;
  for (const [stream, raw] of streams) {
    if (!raw) continue;
    const text = scrubHostPaths(sanitizeString(raw.replaceAll("\0", ""), []));
    const bytes = Buffer.from(text);
    let offset = 0;
    while (offset < bytes.length) {
      let end = Math.min(bytes.length, offset + Math.min(TERMINAL_CHUNK_BYTES, remaining));
      // A continuation byte cannot start the next frame.
      while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      if (end === offset) {
        const last = chunks.at(-1);
        if (last) last.truncated = true;
        return chunks;
      }
      const parsed = CommandOutput.safeParse({
        type: "command.output",
        commandId,
        origin: result.origin,
        stream,
        offset,
        text: bytes.toString("utf8", offset, end),
        truncated: false,
      });
      if (!parsed.success) return [];
      chunks.push(parsed.data);
      remaining -= end - offset;
      offset = end;
    }
  }
  return chunks;
}
