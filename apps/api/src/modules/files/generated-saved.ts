import { createHash } from "node:crypto";
import { ConversationExport, EXPORT_LIMITS, type ExportFormat, exportContentType } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { badRequest } from "../../lib/errors";

export interface GeneratedFileInput {
  requestId: string;
  format: ExportFormat;
  name: string;
  identity: string;
  bytes: Buffer;
  text: string;
  acknowledgeSecrets?: boolean | undefined;
  authorize: (tx: Tx) => Promise<void>;
}

/** Derive the destination from a closed server-owned rendering. This API has no attachment ID or storage path. */
export function generatedFile({
  requestId,
  format,
  name,
  identity,
  bytes,
  text,
}: Omit<GeneratedFileInput, "authorize">) {
  const request = ConversationExport.safeParse({ requestId, destination: "saved", format, name });
  if (
    !request.success ||
    !/^[0-9a-f]{64}$/u.test(identity) ||
    !bytes.length ||
    bytes.length > EXPORT_LIMITS.bytes ||
    Buffer.byteLength(text) > EXPORT_LIMITS.bytes ||
    (format === "markdown"
      ? !bytes.equals(Buffer.from(text))
      : bytes.subarray(0, 5).toString() !== "%PDF-" || bytes.subarray(-6).toString() !== "%%EOF\n")
  )
    throw badRequest("Invalid generated file.");
  return {
    exportKey: requestId,
    exportIdentity: createHash("sha256")
      .update(JSON.stringify([identity, format, name]))
      .update(bytes)
      .digest("hex"),
    contentType: exportContentType(format),
  };
}
