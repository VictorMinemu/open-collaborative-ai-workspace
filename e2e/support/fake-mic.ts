/**
 * Chromium's fake capture device, shared by the dictation specs (dictation.spec.ts, onboarding-stage.spec.ts). Should a
 * runner's headless Chromium never answer `getUserMedia` (macOS did not in 07.13.1.1.5-04), `syntheticMicFallback`
 * gives the page a tone from an oscillator instead, so the real `MediaRecorder`, analyser and upload still run. Install
 * it with `context.addInitScript(syntheticMicFallback, 4_000)` next to the launch args
 * `--use-fake-device-for-media-stream` and `--use-fake-ui-for-media-stream`. No audio is kept anywhere: the fake
 * transcription engine answers with a fixed sentence and stores nothing.
 */

/**
 * Runs in the page before any script: `getUserMedia` for audio answers with Chromium's fake device, or, when that does
 * not answer within `timeoutMs` (or fails), with an oscillator's stream. A late real stream is stopped at once.
 */
export function syntheticMicFallback(timeoutMs: number): void {
  const media = navigator.mediaDevices;
  if (!media?.getUserMedia) return;
  const real = media.getUserMedia.bind(media);
  // Review IN-09: the tone is started inside the first click (a user gesture), so the autoplay policy never leaves
  // its AudioContext suspended when it is needed from a timer later.
  let tone: MediaStream | null = null;
  const prepare = (): MediaStream => {
    if (tone) return tone;
    const audio = new AudioContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    const out = audio.createMediaStreamDestination();
    oscillator.frequency.value = 440;
    gain.gain.value = 0.3;
    oscillator.connect(gain).connect(out);
    oscillator.start();
    void audio.resume();
    tone = out.stream;
    return tone;
  };
  window.addEventListener("pointerdown", () => void prepare(), { capture: true, once: true });
  const synthetic = (): MediaStream => {
    (window as unknown as { __ocwSyntheticMic?: boolean }).__ocwSyntheticMic = true;
    return prepare();
  };
  media.getUserMedia = (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio) return real(constraints);
    return new Promise<MediaStream>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(synthetic());
      }, timeoutMs);
      real(constraints).then(
        (stream) => {
          if (settled) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(stream);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(synthetic());
        },
      );
    });
  };
}
