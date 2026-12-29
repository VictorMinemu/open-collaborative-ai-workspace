# Benchmark: speech to text on 2 cores and 2 GB

2026-12-29. Containers with `--cpus=2 --memory=2g` (swap off) on an Apple Silicon Mac shared with other work (load average
2 to 23), so the speeds vary between rounds. No x86 server was measured.

Audio: read sentences from FLEURS (`es_419`, `ca_es`), one recording per sentence, joined with 0.6 s gaps; two texts read by
a macOS voice; `es_a` with pink noise at 10 dB; 60 s of quiet noise. No private recording was used. The 21 min file holds
every distinct Spanish clip, `es_a`, `es_b` and `es_c` included: do not add them up.

Engines: Cohere Transcribe 2.0 Nano Q8_0 on transcribe.cpp 0.6.0; faster-whisper `small` and `large-v3-turbo`, int8.

## Speed (times real time)

| Sample | Nano | `small` | `large-v3-turbo` |
| --- | --- | --- | --- |
| 154 s, three rounds | 13.57 / 16.51 / 15.89 | 7.17 / 7.46 / 8.06 | 3.52 / 3.11 / 3.56 |
| 36 s, three rounds | 9.42 / 12.12 / 13.52 | 4.77 / 5.62 / 5.37 | 2.26 / 2.55 / 2.32 |
| 21 min, once | 11.52 | 4.85 | not run |
| Loading the model | 0.05 to 0.12 s | 0.48 to 0.65 s | 0.49 to 0.69 s |

## Memory (peak)

| Sample | Nano | `small` | `large-v3-turbo` |
| --- | --- | --- | --- |
| Short samples, process | 807 to 934 MB | 930 to 1,222 MB | 1,327 to 1,525 MB (container at the 2 GB limit) |
| 21 min, process | 1,047 MB | 1,675 MB (container at the 2 GB limit) | not run |

The float16 weights of `large-v3-turbo` that the `whisper` profile pins were killed for memory three times out of three at
2 GB; with 4 GB they ran at 1.66 times real time.

## Word errors

| Sample | Nano | `small` | `large-v3-turbo` |
| --- | --- | --- | --- |
| Spanish, 21 min | **2.60 %** (67/2,578) | 5.43 % (140/2,578) | not run |
| Spanish, `es_a` + `es_b` + `es_c`, 8 min | **2.5 %** (24/959) | 5.3 % (51/959) | 5.2 % (50/959) |
| Spanish, `es_a` with noise | 3.58 % | 9.45 % | 5.21 % |
| Spanish, macOS voice | 0 % | 0 % | 0 % |
| Catalan (`ca_a` / `ca_b` / macOS voice) | 72.5 / 74.3 / 85.5 % | 11.3 / 22.2 / 1.3 % | 5.8 / 7.0 / 0 % |
| 60 s without speech | no text | no text | no text |

Telling Nano that Catalan is Spanish does not help (71 to 82 %).

## The engine as shipped

- 59 min MP3: 241.7 s (14.6 times real time), container peak 1.27 GB, 42,132 characters. Idle: 17 MB. Image: 394 MB.
- MP4, OGG, stereo MP3, a bad ID3 tag and an MP3 that changes format midway: transcribed.
- Video without sound, a playlist, random bytes and a cut MP4: refused (422). More than 60 minutes: refused (413).
- Read-only root, user 10001 and no way out to the internet: checked inside the running container.

## Gate

| Condition | Result |
| --- | --- |
| Faster than real time | Yes: 9.4 times in the slowest round |
| 2 GB or less on 2 cores | Yes: 1.27 GB with a 59 min recording |
| License for commercial use | Yes: Apache-2.0 weights, MIT engine |
| Spanish as good as `small` or better | Yes: half its errors |

Limits of this evidence: read speech, not a conversation; Latin American Spanish; FLEURS is public, so a model may have
seen it. The engine's authors publish 17 to 21 times real time on an AMD Ryzen 7 PRO 4750U.
