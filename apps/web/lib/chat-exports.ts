import {
  ApiError,
  ConversationExport,
  EXPORT_LIMITS,
  ExportSaved,
  exportContentType,
  exportExtension,
  FILE_SENTENCES,
  Id,
} from "@ocw/contracts";
import { ApiRequestError, isApiError } from "./api";
import { getRuntimeConfig } from "./config";
import { installedTransfer, workspaceFetch } from "./workspace-transfer";

const unreachable = () => new ApiRequestError(0, "export_unavailable", "Could not prepare the export.");
async function boundedBlob(res: Response, max: number, signal: AbortSignal) {
  if (!res.body || Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel();
    throw unreachable();
  }
  const source = res.body.getReader();
  const parts: BlobPart[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await source.read();
      signal.throwIfAborted();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > max) throw unreachable();
      parts.push(new Uint8Array(part.value));
    }
    if (!length) throw unreachable();
    return new Blob(parts, { type: res.headers.get("content-type") ?? "" });
  } finally {
    await source.cancel().catch(() => {});
  }
}

/** One explicit action. No blob URL, payload or receipt enters the query cache. */
export async function exportConversation(id: string, input: ConversationExport, signal: AbortSignal) {
  const query = ConversationExport.parse(input);
  const url = `${getRuntimeConfig().apiUrl}/api/v1/conversations/${Id.parse(id)}/export`;
  signal.throwIfAborted();
  const res = await workspaceFetch(
    url,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(query),
      signal,
    },
    undefined,
    query.destination === "download" ? `conversation.${exportExtension(query.format)}` : undefined,
  );
  if (query.destination === "download" && installedTransfer() && res.status === 204)
    return { destination: "installed" as const };
  const blob = await boundedBlob(
    res,
    res.ok && query.destination === "download" ? EXPORT_LIMITS.bytes : 65536,
    signal,
  );
  signal.throwIfAborted();
  const kind = blob.type.split(";")[0]?.trim();
  if (!res.ok) {
    const result = ApiError.safeParse(await readJson(blob));
    throw new ApiRequestError(
      res.status,
      result.success ? result.data.error.code : "export_unavailable",
      "Could not prepare the export.",
    );
  }
  if (query.destination === "saved") {
    if (kind !== "application/json") throw unreachable();
    const result = ExportSaved.parse(await readJson(blob));
    signal.throwIfAborted();
    return { destination: "saved" as const, ...result };
  }
  if (kind !== exportContentType(query.format).split(";")[0]) throw unreachable();
  return { destination: "download" as const, blob };
}

async function readJson(blob: Blob): Promise<unknown> {
  try {
    return JSON.parse(await blob.text());
  } catch {
    return null;
  }
}

const sentences: Record<string, string> = {
  saved_name_taken: "You already have a file with this name. Choose a different name.",
  secret_detected: FILE_SENTENCES.secret_detected,
  saved_files_full_bytes: "Your saved files are full. Delete a file or download this export.",
  saved_files_full_count: FILE_SENTENCES.saved_files_full_count,
  export_active: "Wait for the current answer to finish, then try again.",
  export_timeout: "PDF preparation took too long. Try Markdown.",
  export_busy: "Another export is in progress. Try again shortly.",
  export_too_large: "This conversation exceeds the export limit. Try Markdown or a shorter conversation.",
  export_font_unavailable: "A required PDF font is missing. Try Markdown.",
  export_changed: "This conversation changed. Review it and try again.",
  not_found: "This conversation is no longer available to you.",
  save_failed: "Files is unavailable. Try downloading a copy.",
};
export function exportError(error: unknown) {
  if (isApiError(error)) {
    if ([401, 403, 404].includes(error.status)) return sentences.not_found!;
    if (Object.hasOwn(sentences, error.code)) return sentences[error.code]!;
  }
  return "Could not prepare the export. Try again.";
}
