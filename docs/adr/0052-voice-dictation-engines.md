# ADR-0052: Voice dictation: one organization engine, never a subscription, audio never kept

## Status

Status: Accepted. **Date:** 2026-12-03. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-03:
dictation in every message box to make input easier, in every language with Spanish first (the company's main
language), using the AI providers' own systems, the ChatGPT and Claude subscriptions as the first choice, plus Groq with
a model dropdown, because T3 Code's dictation is very bad in Spanish. Decided under the owner's standing autonomy grant:
decisions D-01 … D-10 in
`.planning/phases/07.13.1.1.5-voice-dictation-in-every-composer-spanish-first/07.13.1.1.5-CONTEXT.md`.
First shipped in v0.5.8.

**Extends, without editing them:** [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md) (a second kind of model,
same gateway rules) and [ADR-0024](0024-module-access-per-unit.md) (a seventh module). See
[Extends, without editing](#extends-without-editing).
**Supersedes:** none.

**Builds on:** [ADR-0017](0017-sign-in-with-chatgpt-per-member.md) (per-member ChatGPT sign-in, Responses API only),
ADR-0018 (the model gateway is the only `@ai-sdk/*` importer and builds every model), ADR-0024 (module access as catalog
deny rules decided by the resolver) and [ADR-0044](0044-subscription-account-pool.md) (the subscription account pool).
The subscriptions stay where they are, for AI chats and runtimes; dictation does not use them (§ 1).

## Context

- **No audio anywhere.** Before this phase no surface recorded, uploaded or transcribed audio. The four composers
  (`apps/web/components/chat/composer.tsx`, `ai-chat/ai-composer.tsx`, `work-zone/composer.tsx`,
  `work-zone/new-session-dialog.tsx`) only took typed text and files, and the desktop app denied the `media` permission
  (`apps/desktop/src/main/security.ts`) with no `NSMicrophoneUsageDescription`.
- **Why T3 Code fails in Spanish.** Its default model is NVIDIA Parakeet, which is English-only; its
  `effectiveSpeechLanguage` returns `"en"` for any single-language model; its default language is `"auto"`; and
  Electron pins `navigator.languages` to en-US. Spanish audio goes to an English model told it is hearing English.
  Dictation here must therefore never use an English-only model and must send the member's language explicitly.
- **The subscriptions cannot transcribe** (research, 2026-12-03):
  - Our Sign in with ChatGPT tokens (ADR-0017) cover the Responses API only; the sign-in scope has no audio or
    transcription.
  - The ChatGPT and Codex desktop dictation uses a private `/backend-api/transcribe` route: undocumented and behind a
    Cloudflare challenge. Calling it would mean impersonating a first-party client.
  - The Codex app-server's `thread/realtime/*` works with ChatGPT auth, but it has no transcription-only mode and is
    unreliable today (openai/codex#59723).
  - Anthropic's terms forbid routing requests through Free, Pro or Max credentials, Claude Code's `voice_stream`
    included.
- **What can transcribe.** Groq's OpenAI-compatible `/openai/v1/audio/transcriptions` (`whisper-large-v3-turbo` about
  $0.04 per hour, `whisper-large-v3` about $0.111 per hour, at least 10 s billed per request, ≤ 25 MB); OpenAI's
  `gpt-4o-mini-transcribe` and `gpt-4o-transcribe` (metered); and speaches (MIT), an OpenAI-compatible server that runs
  a multilingual Whisper on CPU (about 3 GB of RAM for large-v3-turbo int8, about 5.8× real time, one request at a
  time). The AI SDK `ai` 7.0.122 has a stable `transcribe`, and `@ai-sdk/openai`'s `.transcription()` takes `language`
  and `prompt`. The Web Speech API fails in stock Electron and sends audio to Google, so it is not an engine.

## Decision

### 1. Three engines, chosen once per organization, never a subscription (D-01)

An admin picks one organization engine (`DictationEngine` in `packages/contracts/src/dictation.ts`):

- **Groq** (`groq`): `whisper-large-v3-turbo` by default, or `whisper-large-v3`.
- **OpenAI** (`openai`): `gpt-4o-mini-transcribe` by default, or `gpt-4o-transcribe`.
- **Self-hosted Whisper** (`self_hosted`): the `whisper` compose profile (§ 9), model `OCW_WHISPER_MODEL`, by default
  `deepdml/faster-whisper-large-v3-turbo-ct2` (multilingual Whisper large-v3-turbo, int8 on CPU).

**Never an English-only model.** `isMultilingualWhisperModel` refuses `.en`, distil and Parakeet ids; the API's boot
fails on an English-only `OCW_WHISPER_MODEL`, and the profile's downloader refuses one before it fetches anything.

**No subscription engine**, for the reasons in Context: the ChatGPT sign-in scope has no transcription, the private
`/backend-api/transcribe` route is off limits, and Anthropic's terms forbid using Claude subscription credentials this
way. **Revisit:** a Codex realtime engine on the member's ChatGPT plan, once openai/codex#59723 ships a
transcription-only mode that works reliably with ChatGPT auth.

### 2. What it costs, stated plainly (D-01, D-02)

- **Groq and OpenAI are metered.** They are paid services billed to the organization per minute of audio, through the
  organization's own key; Groq bills at least 10 s per request. `DICTATION_ENGINE_META[engine].metered` is true for
  both, every usage row records `metered`, and Settings › Dictation, the release notes and `docs/INSTALL.md` say so.
- **The self-hosted engine is free and private**: no per-minute cost, and the audio never leaves the host.
- **Nothing is billed to a member's subscription**, and no member pays for another (each dictation is the asker's own
  and counts toward the asker's daily minutes, § 7).

### 3. The model gateway builds and runs it (D-05)

`modules/model-gateway` stays the only `@ai-sdk/*` importer (ADR-0018). It gains `resolveTranscription(tx, choice)`,
`transcribe(resolved, input)` and `transcriptionModelsKeys(tx)` (`model-gateway/transcription.ts`):

- **One adapter for the three engines.** Each is a provider instance from `@ai-sdk/openai`'s `createOpenAI` with an
  explicit key and base URL, used through `.transcription(modelId)` and the AI SDK's `transcribe`. Groq's endpoint is
  OpenAI-compatible, so `@ai-sdk/groq` was considered and not added: it would fit `ai` 7.0.122 exactly, but one adapter
  gives one request shape and no new package.
- **Fixed hosts.** Groq at `https://api.groq.com/openai/v1`, OpenAI at `https://api.openai.com/v1`, the self-hosted
  engine at the operator's `OCW_WHISPER_URL`. No admin enters a URL for dictation, so `apps/api/src/lib/egress.ts` is not
  on the request path; instead the whisper host joins the egress guard's platform hosts, so no admin- or model-chosen
  URL can reach it. The test-only `OCW_DICTATION_API_BASE_URL` replaces the two cloud hosts and is refused in
  production.
- **One call, no retries**, `temperature` 0, a 120 s engine timeout. `language` is sent unless the member chose
  automatic detection; Groq and the self-hosted engine are asked for `verbose_json` so they report the duration.
- **The bias prompt** (`dictation/prompt.ts`, `buildDictationPrompt`) only steers spelling: one punctuated sentence in
  the member's language (Spanish: "Hola, ¿qué tal? Esto es un dictado en español, con tildes, eñes y signos de
  puntuación."; English likewise), then "Nombres:" / "Names:" and up to 40 terms: the organization's name and the
  project names the member can see. Terms are deduplicated, stripped of control characters and line breaks, cut to 60
  characters each, and the prompt never exceeds 600 characters. **Never content from chats, messages or files.**
- **Failures are classified, never logged as objects**: no speech → `no_speech`; 413 → `too_long`; 400, 401, 403, 404,
  415, 422 → `engine_refused`; 408, 429, 5xx, network, timeout and anything else → `engine_down`. The AI SDK's error
  object carries the multipart body, so it is never logged (§ 8).

### 4. Settings and keys (D-02)

**Settings › Dictation** (`/settings/dictation`; `GET` / `PUT /api/v1/dictation/settings`, decided with
`provider.manage`, the permission that already governs model providers) holds the engine, its model, the organization's
default language (`es`) and the daily minutes per member (60, at most 1440), in `app.dictation_settings`.

- **Keys.** Each cloud engine's key is either the admin's own, sealed in the secret store as a `SecretReference`
  (`app.secrets` rows of kind `provider_api_key` named "Groq dictation key" and "OpenAI dictation key"), or the key
  already in **Settings › Models**. That key is reused only when its provider row points at the engine's own host
  (OpenAI: no base URL or the catalog default; Groq: an `openai-compatible` row on `api.groq.com`), and only the key is
  used, never that row's base URL. A key is never returned (only a hint), logged or audited.
- **Audit** `dictation.settings_updated { changed, keyChanged }`: the sorted names of the changed fields and whether a
  key changed. Never the key.
- **Off until configured.** No row, or a row with no engine, means dictation is off and the microphone is not shown.
- **Self-hosted only while reachable.** The settings route accepts `self_hosted` only while the `whisper` service
  answers `/health` (probed with a 2 s timeout, cached for 30 s).

### 5. The member's language (D-03)

**Settings › Dictation language** (`/settings/dictation-language`; `GET /api/v1/me/dictation`,
`PUT /api/v1/me/dictation-preferences`) is personal. The member's choice lives in `app.dictation_user_preferences`
(tenant RLS plus the RESTRICTIVE `personal_owner_only` policy, so only the member's own row is ever read or written).

- **Default = the organization's language** (`es` unless an admin changed it). No row, or `null`, follows it.
- **Any of Whisper's 98 languages**, listed by name in the browser's own language.
- **Detect automatically** (`auto`) is an opt-in only. Otherwise the language is always sent to the engine.

### 6. Access (D-04)

- **Grain `dictation.use`** (chat surface), held by every role and decided by the resolver.
- **Module `dictation`** (pattern `dictation.*`), the catalog's seventh module: admins and unit leads turn Dictation off
  per organization, unit or person in Settings › Modules (ADR-0024). The off page reads "Dictation is turned off for
  you".
- **Bots never dictate.** `dictation.use` is not an agent grain, the routes are `authz: "user"` and the cell's token and
  device tokens are refused.

### 7. The route (D-05)

`POST /api/v1/me/dictation?durationMs=<int>` takes the raw recording and answers `DictationResult { text, language,
durationMs }`. Its refusals that cost nothing come first, before the body is read:

1. the per-member rate limit (`OCW_DICTATION_RATE_LIMIT_PER_MINUTE`, 20 a minute by default) → 429
   `dictation_rate_limited`;
2. the declared duration, at most 5 minutes (`DICTATION_MAX_MS` 300 000) → 413 `dictation_too_long`;
3. the content type, one of `audio/webm`, `audio/ogg`, `audio/mp4`, `audio/mpeg`, `audio/wav` → 415
   `dictation_unsupported_audio`;
4. the size, at most 10 MB (`DICTATION_MAX_BYTES`) → 413 `dictation_too_large`;
5. in one tenant transaction: `dictation.use`, an engine (`dictation_not_configured`) and the member's daily minutes,
   counted per UTC day (`dictation_cap`, 429).

Then the bytes' magic numbers must match the declared type, the gateway transcribes (§ 3), and the route:

- **records one usage row** in `app.dictation_usage_records` (append-only: engine, model, `metered`, `audio_ms`) for a
  transcript and for "no speech" (the engine processed the audio), never for a refusal or an engine failure. It counts
  the **larger** of the declared duration (MediaRecorder WebM carries none) and the engine's, so under-declaring never
  lowers the bill;
- **audits** `dictation.transcribed { engine, model, seconds, result }` with `result` `ok` or the error code, never the
  text;
- **answers every refusal and failure with a fixed sentence** from `DICTATION_ERRORS`, for example "You've used today's
  dictation minutes. They reset at midnight UTC." or "The dictation service didn't answer. Try again in a moment."

The cap refuses once today's usage has reached it; the one clip that starts under it and crosses it is kept.

### 8. Privacy: the audio is never kept (D-05)

- **The audio lives only in the request's memory**, from the raw body to the gateway call. It is never written to the
  database, Garage, a temporary file, a log line or an audit row. The transcript goes back to the asker only and is
  inserted into their own composer; it is not stored until they send it as an ordinary message.
- **Never logged.** Neither the audio, the transcript, the bias prompt nor a key appears in an API log line; the AI SDK
  error object is never logged. The integration tests capture the API's logs at debug level and read the audit rows to
  prove it (`dictation/transcribe.int.test.ts`, `settings.int.test.ts`).
- **The self-hosted engine logs at `warning`** (`LOG_LEVEL` and `UVICORN_LOG_LEVEL`), so speaches and uvicorn never
  log a request or a transcript.
- **The cloud engines** receive the audio, the language and the bias prompt under the organization's own key and their
  own data terms. Choosing one is an admin's decision; the self-hosted engine is the private choice.

### 9. The `whisper` compose profile (D-08)

`infra/whisper/compose.yaml`, off by default, follows the Presidio `pii` pattern: the operator appends `whisper` to
`COMPOSE_PROFILES` and sets `OCW_WHISPER_URL=http://whisper:8000` (`docs/INSTALL.md` › Dictation).

- **`whisper-model`**: a one-shot downloader (`fetch-model.py`, `restart: "no"`) on its own `whisper-fetch` network,
  the only one with a route out. It fetches the model's files once into the `whisper-models` volume (about 1.6 GB) and
  refuses English-only ids.
- **`whisper`**: speaches `0.9.0-rc.3-cpu`, pinned by digest, offline (`HF_HUB_OFFLINE=1`) on the internal `whisper`
  network shared only with the api. No published port, a read-only root, no capabilities, `mem_limit` 4 GB, its web UI
  off.
- **Throughput.** On CPU, about 3 GB of RAM with the model loaded and about 5.8× real time (estimates), **one request at
  a time**: simultaneous dictations wait their turn.

### 10. The desktop app (D-07)

The desktop app shows the workspace's own web app, so it needs only the microphone
(`apps/desktop/src/main/media-permission.ts`, wired in `security.ts`):

- **Audio only, the workspace's web origin only.** A `media` request that asks for exactly audio from that origin is
  allowed; video, screen capture and every other origin stay denied.
- **macOS asks once.** `systemPreferences.askForMediaAccess("microphone")` on first use; any error denies.
- **`mac.extendInfo.NSMicrophoneUsageDescription`** in `electron-builder.yml`. The hardened-runtime audio-input
  entitlement comes with signing in Phase 9.
- The member's setting decides the language (§ 5), never the system's or Electron's `navigator.languages`.

### 11. The web (D-06)

- **The four composers** (chat, AI chat, the Work Zone composer and the New session dialog's first prompt) mount one
  hook, `useDictation`, and two components, `DictationButton` (beside the paperclip) and `DictationBar` (inside the
  card, above the textarea).
- **Shown only when it can work**: the caller holds `dictation.use`, the organization has an engine (`GET
  /me/dictation` → `available`) and the browser has `MediaRecorder`, `getUserMedia` and a secure context.
- **Click to toggle, hold Ctrl+M to talk** (⌘M too where the system lets it through; on macOS ⌘M is Minimize, so the
  tooltip names Ctrl+M). While recording: level bars, the timer, Cancel (Esc) and Done (Enter or click), taken by the
  recording instance so they never reach a composer's send handler. Then "Transcribing…".
- **Inserted at the caret** saved when recording started, with a space only where needed. **It never sends**; the
  textarea stays editable.
- **Recording**: `audio/webm;codecs=opus`, else `audio/webm`, else `audio/mp4`; mono, 32 kbps; stops by itself at 5
  minutes or at the member's remaining daily minutes; the microphone is released on Done, Cancel, errors and unmount;
  the audio stays in memory.
- **A blocked microphone** shows one line on how to allow it, worded for the browser or the desktop app; API refusals
  show the API's sentence. State goes to a polite live region and the button carries `aria-pressed`; 44 px targets on
  phones.

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| "`modules/model-gateway` is the only `@ai-sdk/*` importer and resolves every `ModelRef`" | ADR-0018; AGENTS.md AI layer row | A second kind of model: the gateway also builds and runs transcription models (`resolveTranscription`, `transcribe`), with the same rules: provider instances with explicit keys, no string model id, errors never logged as objects (§ 3). Dictation has no `ModelRef` and writes its own usage rows (§ 7), not AI chat usage. | The run loop, `buildModelMessages` and one usage record per generation, for chats. |
| Modules are catalog deny rules decided by the resolver | ADR-0024; `packages/contracts/src/module-access.ts` | A seventh module, `dictation` (`dictation.*`, entry `dictation.use`), on by default (§ 6). | How modules are turned off, by whom, and that a lead never turns one off for an admin. |

## Consequences

### Positive

- Every member can speak instead of typing in every message box, in Spanish by default and in any of 98 languages,
  with a multilingual model that is always told the language.
- An organization can dictate for free and privately with the `whisper` profile, or pay per minute for a faster cloud
  engine; who pays is stated in the settings, the release notes and the install guide.
- The audio is never kept, and the rules that keep it so are on the line of AGENTS.md agents read before touching the
  model gateway.

### Limits

- **No streaming.** The text appears after Done, not while the member speaks.
- **HTTPS or `localhost` only.** Browsers give the microphone only to a secure context; a plain-HTTP install hides the
  button.
- **One clip may cross the daily cap.** The cap is checked before the call; the clip that crosses it is kept and
  counted.
- **The self-hosted engine does one request at a time** on CPU; simultaneous dictations wait.
- **The UI strings are English**, like the rest of the app; the member's language decides only what the engine hears.
- **A failed dictation must be recorded again**: the audio is never stored, so nothing can be retried later.

### Deferred

Streaming or live transcription; a Codex realtime engine on the ChatGPT subscription once openai/codex#59723 ships a
transcription mode; on-device Whisper in the desktop app; voice commands; dictation in the native mobile app (MVP7).

### Validation

By plan: 01 the contracts (`dictation.test.ts`, `permissions.test.ts`, `module-access.test.ts`), the three tables and
their isolation on real PostgreSQL (`dictation-schema.int.test.ts`, `rls-isolation.int.test.ts`,
`upgrade.int.test.ts`) and the module on/off cases (`module-access.int.test.ts`); 02 the fake engine
(`infra/fake-model/fake-transcription.test.mjs`), the `whisper` profile (`compose-whisper.test.mjs`) and the desktop
permission (`media-permission.test.ts`); 03 the gateway against the fake (`transcription.test.ts`), the prompt, audio
and health units, and the routes on real PostgreSQL against the fake engine (`settings.int.test.ts`,
`transcribe.int.test.ts`: limits, cap, rate limit, usage, audit without text, log capture, other-member, cross-tenant,
module and bot cases); 04 the recorder, hook and controls with a mocked `MediaRecorder` (`dictation.test.ts`,
`dictation-controls.test.tsx`); 05 these notes and the runtime at 0.5.8 (`bundle.test.ts`,
`check-runtime-version.mjs`); 06 the two settings pages and the CI-only e2e `e2e/tests/dictation.spec.ts` with
Chromium's fake audio capture (mic → Done → the fake's text inserted in the Work Zone and chat composers), axe in both
themes and review screenshots `07131115-*` at 390 and 1440 px in both themes. No test calls a real provider or
downloads a real model. The owner's UAT confirms Spanish dictation with a real Groq key.
