import {
  CanonicalSignInOrigin,
  KEY_IMPORT_LIMITS as cap,
  KeyImportOrdinal,
  KeyImportReason,
} from "@ocw/contracts";
import { z } from "zod";

export const PreviewRows = z
  .array(
    z.union([
      z.strictObject({ ordinal: KeyImportOrdinal, origin: CanonicalSignInOrigin }),
      z.strictObject({ ordinal: KeyImportOrdinal, reason: KeyImportReason }),
    ]),
  )
  .max(cap.records)
  .refine((rows) => rows.every((r, i) => r.ordinal === i + 1));
export const SelectedOrdinals = z
  .array(KeyImportOrdinal)
  .min(1)
  .max(cap.selected)
  .refine((ids) => new Set(ids).size === ids.length);
export const SelectedLogins = z
  .array(
    z.strictObject({
      ordinal: KeyImportOrdinal,
      origin: CanonicalSignInOrigin,
      username: z.string().min(1).max(512),
      password: z.string().min(1).max(4096),
    }),
  )
  .min(1)
  .max(cap.selected);
export type SelectedLogin = z.infer<typeof SelectedLogins>[number];
