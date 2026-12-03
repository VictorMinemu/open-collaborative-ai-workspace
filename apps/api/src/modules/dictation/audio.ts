import { DICTATION_AUDIO_TYPES, type DictationAudioType } from "@ocw/contracts";
import { fileTypeFromBuffer } from "file-type";

/**
 * 07.13.1.1.5 (D-05): what `POST /me/dictation` accepts. The declared type is checked before a byte of the body is read
 * (`audioEssence`); the bytes are checked against it once read (`matchesAudio`, by magic bytes), so nothing but the
 * declared audio format ever reaches an engine.
 */

/** The declared `Content-Type`'s essence (lowercase, parameters dropped) when it is one of the accepted types. */
export function audioEssence(contentType: string | undefined): DictationAudioType | null {
  const essence = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (DICTATION_AUDIO_TYPES as readonly string[]).includes(essence)
    ? (essence as DictationAudioType)
    : null;
}

/** The extensions `file-type` reports for each accepted type (Opus in Ogg reports `opus`, Safari's MP4 `m4a`). */
const EXTENSIONS: Record<DictationAudioType, readonly string[]> = {
  "audio/webm": ["webm"],
  "audio/ogg": ["ogg", "opus", "oga"],
  "audio/mp4": ["mp4", "m4a"],
  "audio/mpeg": ["mp3"],
  "audio/wav": ["wav"],
};

export async function matchesAudio(essence: DictationAudioType, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength === 0) return false;
  const found = await fileTypeFromBuffer(bytes).catch(() => undefined);
  return found !== undefined && EXTENSIONS[essence].includes(found.ext);
}
