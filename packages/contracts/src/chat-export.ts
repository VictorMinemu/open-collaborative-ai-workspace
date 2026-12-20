import { z } from "zod";
import { Id } from "./common";
import { SavedFileName } from "./files";

export const EXPORT_LIMITS = {
  rows: 5000,
  text: 8 * 1024 * 1024,
  bytes: 32 * 1024 * 1024,
  pages: 500,
  timeoutMs: 30000,
} as const;
export const ExportFormat = z.enum(["markdown", "pdf"]);
export type ExportFormat = z.infer<typeof ExportFormat>;
export const ConversationExport = z
  .discriminatedUnion("destination", [
    z.strictObject({ format: ExportFormat, destination: z.literal("download") }),
    z.strictObject({
      format: ExportFormat,
      destination: z.literal("saved"),
      requestId: Id,
      name: SavedFileName,
      acknowledgeSecrets: z.literal(true).optional(),
    }),
  ])
  .refine(
    (s) => s.destination === "download" || s.name.toLowerCase().endsWith(s.format === "pdf" ? ".pdf" : ".md"),
  );
export type ConversationExport = z.infer<typeof ConversationExport>;
export const ExportSaved = z.strictObject({ savedFileId: Id });
export type ExportSaved = z.infer<typeof ExportSaved>;
export const exportExtension = (format: ExportFormat) => (format === "pdf" ? "pdf" : "md");
export const exportContentType = (format: ExportFormat) =>
  format === "pdf" ? "application/pdf" : "text/markdown; charset=utf-8";
