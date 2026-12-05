/**
 * 07.13.1.1.5 (D-02): whether the self-hosted Whisper of the `whisper` compose profile answers right now. Settings ›
 * Dictation offers the engine only while it does. `GET <OCW_WHISPER_URL>/health`, cached for `ttlMs` so a settings page
 * never probes more than once every 30 s; any error, timeout or non-2xx answer is "unreachable". The URL is the
 * operator's own env, never an admin's input.
 */
export interface WhisperHealth {
  reachable(): Promise<boolean>;
}

export function createWhisperHealth(opts: {
  url: string | null;
  fetch?: typeof fetch;
  ttlMs?: number;
  timeoutMs?: number;
}): WhisperHealth {
  const fetchImpl = opts.fetch ?? fetch;
  const ttlMs = opts.ttlMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 2_000;
  let cached: { value: boolean; at: number } | null = null;
  let inflight: Promise<boolean> | null = null;

  async function probe(url: string): Promise<boolean> {
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/u, "")}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    }
  }

  return {
    async reachable() {
      const url = opts.url;
      if (!url) return false;
      if (cached && Date.now() - cached.at < ttlMs) return cached.value;
      // Concurrent callers share one probe.
      inflight ??= probe(url).then((value) => {
        cached = { value, at: Date.now() };
        inflight = null;
        return value;
      });
      return inflight;
    },
  };
}
