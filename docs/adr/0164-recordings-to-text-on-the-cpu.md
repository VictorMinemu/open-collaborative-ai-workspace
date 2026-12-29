# ADR-0164: Recordings to text on the CPU, for agents

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

People want to give their agent a video or a voice recording and get a transcript or a summary (meeting of 2026-12-28,
point 23). Agents could not read audio or video at all. The condition was a gate: a model that runs on a plain server, on
2 cores and 2 GB, faster than real time, with a license for commercial use and Spanish at least as good as Whisper
`small`. Measured in a container with exactly those limits (`.planning/quick/261229-vtx-cpu-transcription`; word errors over
21 minutes of read Latin American Spanish from FLEURS, `large-v3-turbo` over the first 8 of them only, where the other two
score 2.5 % and 5.3 %):

| Model (int8) | Speed, 2 cores | Peak RAM | Spanish word errors | License |
| --- | --- | --- | --- | --- |
| Cohere Transcribe 2.0 Nano | 12 to 16 × real time | 0.9 GB; 1.3 GB for a 59 min recording | 2.6 % | Apache-2.0 |
| faster-whisper `small` | 5 to 7.5 × | 1.2 GB; 1.7 GB on 21 min | 5.4 % | MIT |
| faster-whisper `large-v3-turbo` | 2.3 to 3.5 × | at the 2 GB limit | 5.2 % | MIT |

ADR-0052's dictation engines do not fit: Groq and OpenAI send the audio out and are paid by the minute, a dictation is at
most 5 minutes, and the self-hosted one needs 4 GB. YouTube's terms forbid automated access and downloads, and its
captions API answers only to who can edit the video.

## Decision

1. **One more kind of file for `ocw_attachment_read`.** No new tool, table or screen. While the transcriber is on, an audio
   or video attachment is listed as readable and its read returns timed lines. The route decides, counts, taints and
   audits it like every file (ADR-0037), and decides again after the work, before it answers. The transcript is outside
   content: it gives no permission.
2. **An optional engine, off by default**: compose profile `transcribe`, `OCW_TRANSCRIBE_URL`. Cohere Transcribe 2.0 Nano
   (Q8_0) through transcribe.cpp (MIT), with PyAV's FFmpeg for the containers. Built locally from hash-locked wheels; the
   weights are fetched once and checked against their sha256. No port, no route out, read-only, no capabilities, shared
   only with the api. It speaks the OpenAI-compatible request, so `model-gateway` builds its model like the others.
3. **A process per recording.** The model loads in a tenth of a second, so each recording gets its own process: a file that
   breaks FFmpeg or fills the memory ends that process only. Playlist formats and every protocol are refused, so a file
   cannot make FFmpeg open another address.
4. **Beside the chat, one at a time.** One lease in Redis covers the whole installation. A call waits up to 20 s; if the
   work is not done it answers `busy` with a sentence that tells the agent to come back, with a long task (ADR-0042) when
   it is long. The next call finds the transcript.
5. **Limits.** 60 minutes by default (`OCW_TRANSCRIBE_MAX_MINUTES`, up to 90, what 2 GB hold), 100 MiB, and
   before that the installation's own attachment limit (25 MiB by default). One read returns 64,000 characters, about an
   hour of talk; a cut transcript says that it is incomplete.
6. **No copy is kept on purpose.** Audio is only in memory. The transcript waits two hours in Redis for the call that comes
   back and the questions after it (a Redis snapshot on disk can hold it until the next one); it is never in the audit or
   a log, and in the database only if the agent writes it in its answer. Nothing goes to an outside service.
7. **Never downloaded from a video site.** The agent is told on every turn that could fetch one that it must not download a video
   or its captions from YouTube or a similar site, by any tool, and to ask for the file or its subtitles and say why.
   Subtitle files (`.srt`, `.vtt`, `.sbv`) are read as text, with or without the engine.

## Consequences

- **No Catalan.** The model does not know it (75 % word errors) and does not say so; a note before each transcript tells
  the agent. Whisper does (`small` 15 %, `large-v3-turbo` 6 %), so a second engine would be the way, not this one.
- It names no speakers: the engine has no diarization.
- Read sentences are easier than a real meeting: expect more errors with crosstalk or a poor microphone.
- The speeds are from an Apple Silicon machine. The engine's authors publish 17 to 21 × on an AMD Ryzen 4750U; a shared
  virtual server is slower and was not measured.
- A phone video passes 25 MiB in a few seconds to a minute. An operator who wants them raises `OCW_ATTACHMENT_MAX_BYTES`.
- One person's long recording makes the next one wait. That is the price of 2 GB; more slots mean more memory.
- The rule about video sites is an instruction to the agent, not a technical block.
- The FFmpeg in the image carries x264 and x265 (GPL). It is a separate program in its own container, under terms the
  project's AGPL accepts.
