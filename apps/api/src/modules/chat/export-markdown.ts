import { EXPORT_LIMITS } from "@ocw/contracts";
import { z } from "zod";
import { HttpError } from "../../lib/errors";
import { visibleMarkdown } from "./visible-markdown";

export const ExportRow = z.strictObject({
  author: z.string().min(1).max(512),
  at: z.iso.datetime(),
  edited: z.boolean(),
  body: z.string().max(200000),
  reply: z.union([z.number().int().min(1).max(EXPORT_LIMITS.rows), z.literal("unavailable")]).nullable(),
  quote: z.string().max(2048).nullable(),
  files: z.array(z.string().max(512)).max(100),
});
export type ExportRow = z.infer<typeof ExportRow>;
export const ExportRows = z.array(ExportRow).max(EXPORT_LIMITS.rows);
export const tooLarge = () =>
  new HttpError(413, "export_too_large", "The conversation is too large to export.");
const link = /\b(?:https?|ftp|file|data|javascript):[^\s<>()]+/giu;

// Private URLs, hidden HTML and source destinations are never portable conversation content.
// Keep line breaks, code indentation, list markers and readable labels. No external fetches.
export function portableText(body: string): string {
  return visibleMarkdown(body.replace(/\r\n?/gu, "\n"))
    .replace(link, (url) => {
      if (!/^https?:\/\//iu.test(url)) return "[private link]";
      const parsed = URL.parse(url);
      if (
        !parsed ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        /\/(?:share|invite|reset|auth|token|download|preview)s?(?:\/|$)/iu.test(parsed.pathname)
      )
        return "[private link]";
      return url;
    })
    .replace(/!?\[([^\]\n]*)\]\s*\([^)]*(?:\)|$)/gu, "$1")
    .replace(/<(?=[a-z!/\\?])/giu, "&lt;")
    .normalize("NFC");
}
export function safeFileLabel(value: string) {
  const name = value
    .split(/[/\\]/u)
    .at(-1)
    ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
    .normalize("NFC")
    .trim();
  return name && name !== ".." && name !== "."
    ? portableText(name).slice(0, 255) || "Attachment"
    : "Attachment";
}
export const exportTime = (at: string) => `${at.slice(0, 10)} ${at.slice(11, 19)} UTC`;
export const replyLabel = (n: ExportRow["reply"]) =>
  n === "unavailable" ? "Reply to unavailable message" : `Reply to #${n}`;

function line(text: string) {
  return text.replace(/\s+/gu, " ").replace(/[\\`*_[\]<>#~|]/gu, (token) => `\\${token}`);
}
export function renderMarkdown(rows: readonly ExportRow[]) {
  const parts = ["# Conversation", ""];
  for (const [i, row] of rows.entries()) {
    parts.push(
      `## #${i + 1} · ${line(row.author)} · ${exportTime(row.at)}${row.edited ? " · Edited" : ""}`,
      "",
    );
    if (row.reply) parts.push(`_${replyLabel(row.reply)}_`, "");
    if (row.quote) parts.push(`> ${line(row.quote)}`, "");
    if (row.body) parts.push(row.body, "");
    if (row.files.length) parts.push(...row.files.map((f) => `- File: ${line(f)}`), "");
  }
  const bytes = Buffer.from(parts.join("\n"));
  if (bytes.length > EXPORT_LIMITS.bytes) throw tooLarge();
  return bytes;
}
