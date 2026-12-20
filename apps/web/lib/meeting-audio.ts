import { MEETING_AUDIO as limits } from "@ocw/contracts";

const message = "Choose a shorter 16-bit PCM WAV clip or a prepared transcript.";
function check(value: boolean): asserts value {
  if (!value) throw new Error(message);
}
/** The header is independent for each segment. No byte slice of compressed
 * audio is treated as a standalone clip. */
function header(frames: number) {
  const data = new DataView(new ArrayBuffer(limits.header + frames * 2));
  const bytes = new Uint8Array(data.buffer);
  const string = (offset: number, s: string) => bytes.set(new TextEncoder().encode(s), offset);
  string(0, "RIFF");
  data.setUint32(4, bytes.length - 8, true);
  string(8, "WAVEfmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, limits.rate, true);
  data.setUint32(28, limits.rate * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  string(36, "data");
  data.setUint32(40, frames * 2, true);
  return data;
}
export type OpenedAudio = Awaited<ReturnType<typeof readMeetingAudio>>;

export async function readMeetingAudio(file: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  check(file.size > limits.header && file.size <= limits.header + 2 * limits.frames);
  const raw = await file.slice(0, limits.header).arrayBuffer();
  const view = new DataView(raw);
  const chunk = (start: number, n: number) => new TextDecoder().decode(new Uint8Array(raw, start, n));
  const short = (at: number) => view.getUint16(at, true);
  const word = (at: number) => view.getUint32(at, true);
  const channels = short(22),
    rate = word(24),
    stride = channels * 2;
  check(
    chunk(0, 4) === "RIFF" &&
      word(4) === file.size - 8 &&
      chunk(8, 8) === "WAVEfmt " &&
      word(16) === 16 &&
      short(20) === 1 &&
      (channels === 1 || channels === 2) &&
      rate >= 8000 &&
      rate <= 96000 &&
      word(28) === rate * stride &&
      short(32) === stride &&
      short(34) === 16 &&
      chunk(36, 4) === "data" &&
      word(40) === file.size - limits.header &&
      word(40) % stride === 0,
  );
  const inputFrames = word(40) / stride;
  check(inputFrames <= rate * 7200);
  const totalFrames = Math.floor((inputFrames * limits.rate) / rate);
  check(totalFrames > 0 && totalFrames <= limits.frames);
  const parts = Math.ceil(totalFrames / limits.partFrames);
  signal?.throwIfAborted();
  let source: Blob | undefined = file;
  return {
    parts,
    totalFrames,
    close() {
      source = undefined;
    },
    async part(index: number, partSignal?: AbortSignal) {
      const start = index * limits.partFrames;
      const assertLive = () => {
        signal?.throwIfAborted();
        partSignal?.throwIfAborted();
        check(Boolean(source));
      };
      assertLive();
      check(Number.isSafeInteger(index) && index >= 0 && index < parts);
      const frames = Math.min(limits.partFrames, totalFrames - start);
      const out = header(frames);
      try {
        // 16k output frames per read. At 96 kHz stereo this holds under 400 kB
        // alongside the 9.6 MB output, even for a two-hour source.
        for (let i = 0; i < frames; i += limits.rate) {
          const end = Math.min(frames, i + limits.rate);
          const from = Math.floor(((start + i) * rate) / limits.rate);
          const until = Math.min(inputFrames, Math.ceil(((start + end) * rate) / limits.rate));
          const buffer = await source!
            .slice(limits.header + from * stride, limits.header + until * stride)
            .arrayBuffer();
          try {
            assertLive();
            check(
              buffer.byteLength === (until - from) * stride &&
                buffer.byteLength + out.byteLength <= limits.workingBytes,
            );
            const pcm = new DataView(buffer);
            for (let j = i; j < end; j++) {
              const a = Math.floor(((start + j) * rate) / limits.rate) - from;
              const b = Math.max(a + 1, Math.floor(((start + j + 1) * rate) / limits.rate) - from);
              let sum = 0;
              for (let k = a * stride; k < b * stride; k += 2) sum += pcm.getInt16(k, true);
              out.setInt16(limits.header + j * 2, Math.round(sum / ((b - a) * channels)), true);
            }
          } finally {
            new Uint8Array(buffer).fill(0);
          }
        }
        assertLive();
        return out.buffer;
      } catch (error) {
        new Uint8Array(out.buffer).fill(0);
        throw error;
      }
    },
  };
}
