import { DICTATION_AUDIO_TYPES, type DictationAudioType, dictationBytesToMs } from "@ocw/contracts";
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

/** WAV formats whose bytes per second follow from the header: PCM, IEEE float, A-law, µ-law, extensible. */
const WAV_FORMATS = new Set([1, 3, 6, 7, 0xfffe]);

/**
 * A WAV's length from its own header (PURE): every byte after the `data` chunk's header, at the `fmt ` chunk's sample
 * rate × channels × sample size. The declared data size is ignored (a decoder reads to the end when it lies), so this
 * is never shorter than what an engine decodes. Null when there is no usable header.
 */
function wavDurationMs(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let bytesPerSecond: number | null = null;
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt " && size >= 16 && at + 24 <= bytes.byteLength) {
      const format = view.getUint16(at + 8, true);
      const channels = view.getUint16(at + 10, true);
      const rate = view.getUint32(at + 12, true);
      const bits = view.getUint16(at + 22, true);
      if (!WAV_FORMATS.has(format) || channels === 0 || rate === 0 || bits < 8) return null;
      bytesPerSecond = rate * channels * Math.ceil(bits / 8);
    } else if (id === "data") {
      if (bytesPerSecond === null) return null;
      return Math.ceil(((bytes.byteLength - (at + 8)) * 1000) / bytesPerSecond);
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Review CR-01: the server's own measure of a clip, never the client's. WAV from its header; a compressed type from its
 * bytes at the type's ceiling (`dictationBytesToMs`), the shortest it can last. Null = not measurable (refused).
 */
export function measuredAudioMs(essence: DictationAudioType, bytes: Uint8Array): number | null {
  if (essence === "audio/wav") return wavDurationMs(bytes);
  return dictationBytesToMs(essence, bytes.byteLength);
}

/** The meeting protocol accepts exactly one complete, canonical PCM WAV window. */
export function meetingFrames(audio: Uint8Array): number | null {
  const dataBytes = audio.byteLength - 44;
  if (dataBytes < 2 || dataBytes % 2 !== 0 || dataBytes > 300 * 16000 * 2) return null;
  const b = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  if (
    b.toString("latin1", 0, 4) !== "RIFF" ||
    b.toString("latin1", 8, 16) !== "WAVEfmt " ||
    b.toString("latin1", 36, 40) !== "data" ||
    b.readUInt32LE(4) !== 36 + dataBytes ||
    b.readUInt32LE(16) !== 16 ||
    b.readUInt16LE(20) !== 1 ||
    b.readUInt16LE(22) !== 1 ||
    b.readUInt32LE(24) !== 16000 ||
    b.readUInt32LE(28) !== 32000 ||
    b.readUInt16LE(32) !== 2 ||
    b.readUInt16LE(34) !== 16 ||
    b.readUInt32LE(40) !== dataBytes
  )
    return null;
  return dataBytes / 2;
}
