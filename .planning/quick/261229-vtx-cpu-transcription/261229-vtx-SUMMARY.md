---
quick_id: 261229-vtx
status: complete
date: 2026-12-29
adr: 0164
migration: none
---

# Recordings to text on the CPU

The gate passed (`261229-vtx-BENCHMARK.md`). With the optional `transcribe` profile on, a person attaches audio or video to
a chat with their agent and asks for the transcript or a summary. The agent reads it with `ocw_attachment_read`.

## What was built

- `infra/transcribe`: Cohere Transcribe 2.0 Nano on the CPU, one process per recording, no port, no route out.
- `agent-channel/recordings.ts`: one recording at a time for the installation. After 20 s the agent is told to come back.
- Subtitle files (`.srt`, `.vtt`, `.sbv`) read as text, with or without the engine.
- Agents are told not to download from YouTube or similar sites, to ask for the file or subtitles and to say why.

## Review findings, fixed

- A failure was forgotten before the next call could read it.
- A transcript cut at 64,000 characters did not say so.
- A stalled object store or a Redis outage could hold the only slot.
- The advice for recordings over 90 minutes stopped the profile from starting: the maximum is now 90.
- A file whose audio format changes midway lost its second part.

## Verified

- Focused Vitest suites, `node --test` of the compose profiles, the engine's Python tests, typecheck of the four packages
  touched, Biome and `pnpm guard`.
- The shipped container with real files, and once the whole path from an attached MP4 to the answer of the route.
- Not run: `pnpm verify` (the coordinator runs it on the integrated tree), a conversation with a real agent and model, an
  x86 server.

## Known limits

- No Catalan and no speaker names.
- Attachments stop at 25 MiB unless `OCW_ATTACHMENT_MAX_BYTES` is raised.
- The rule about video sites is an instruction, not a technical block.
- `.env.example` does not list the three `OCW_TRANSCRIBE_*` variables: this session could not open that file.
