---
quick_id: 261229-vtx
mode: quick-full
date: 2026-12-29
adr: 0164
---

# Recordings to text on the CPU (meeting of 2026-12-28, point 23)

Planned and executed inline, without planner or executor agents. One independent read-only agent reviewed the result.

## Phase A: the gate

Container with 2 cores and 2 GB. Compare Cohere Transcribe 2.0 Nano with faster-whisper on Spanish, Catalan, noise and
silence. Continue only if all four hold: faster than real time, 2 GB or less, a license for commercial use, and Spanish at
least as good as Whisper `small`. Result in `261229-vtx-BENCHMARK.md`: **passed**.

## Phase B: the smallest useful thing

1. `infra/transcribe`: optional engine (compose profile `transcribe`), no port, no route out, one process per recording.
2. `model-gateway`: the engine as an OpenAI-compatible transcription model.
3. `agent-channel/recordings.ts`: `ocw_attachment_read` on audio and video, one at a time, beside the chat.
4. Subtitle files read as text. Agents ask for the file instead of downloading from a video site.
5. ADR-0164 and `docs/INSTALL.md`.

## Must hold

- Off by default. No migration, no new tool, no new screen.
- The access decision of ADR-0037 is unchanged and taken again after the work.
- Audio is never stored or sent out. The transcript is outside content and gives no permission.
- A long recording does not hold the chat. A broken or hostile file ends its own process only.
- No download from YouTube or similar sites.
