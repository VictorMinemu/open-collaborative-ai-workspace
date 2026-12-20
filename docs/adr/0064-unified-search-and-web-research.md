# ADR-0064: Unified search and web research

## Status

Accepted on 2026-12-13 for phase 07.28. This decision supersedes the following section of ADR-0010 only.

> **Internet without paid or hosted search (D-09).**
> - `web_fetch` is OpenClaw core. `web_search` uses the official keyless `@openclaw/duckduckgo-plugin@2026.9.7`,
>   bundled with a pinned sha512, or SearXNG through the optional `search` compose profile.
> - Brave is excluded (paid), and hosted Codex search is off (`openaiCodex.enabled: false`).
> - The provider is pinned only when its plugin is loaded; with `OCW_BUNDLED_PLUGINS=none`, DuckDuckGo can arrive
>   through the marketplace instead (ADR-0011).

The plugin approval process in ADR-0011, the model gateway in ADR-0018, the audience rules in ADR-0023, the per-tool
approval exclusions in ADR-0026 and the long-task scheduler in ADR-0042 remain in effect.

## Context

A disconnected search plugin cannot check the live reader set, distinguish a failed engine from an empty search
or verify a quotation for a later report. Internally, a file name or a single matching sentence can disclose a
private conversation. We need a common, permission-aware retrieval path and reproducible evidence for longer work.
A new installation must be able to search without a paid account or a model download.

## Decision

### Public web

The control plane owns `modules/web-research`. Bots call `ocw_web_search` and `ocw_web_read` through the Agent
Channel API. Native `web_search`, `web_fetch` and hosted Codex search stay disabled in the cell. A Marketplace
installation, upgrade or uninstall cannot grant these tools. Keep the compatibility provider inventory for old
clients. Existing organizations choosing SearXNG inherit that first engine in the migration. New organizations
start with DuckDuckGo. Subsequent choices are in **Settings → Web search**, governed by `bot.manage`. The old
bot policy column no longer decides routing.

Organization models in AI chats use `web_search` and `web_read` with the same chain and reader. A ChatGPT plan
keeps hosted search and can use the shared reader. The AI chat Web switch, organization policy and server switch
apply. Bot turns also need the effective Internet capability. The API checks delivered and current authority,
including an active turn, requester, consent and HR restrictions. Stop wins over a late result. Bot searches and
reads have independent per-turn limits of five calls and ten pages. Internal search has ten calls. These claims
are outside the generic eight-call budget. Three internal tools and four research tools increase the platform
reserve from 37 to 44, leaving 84 catalog slots. The two web tools replace the two native catalog entries.

Question kind chooses the initial order. General questions start with engines and news prefers SearXNG news.
Quick facts, research, Spanish law and code use relevant direct sources. The eleven adapters cover Wikipedia,
OpenAlex, arXiv, Crossref, PubMed, GitHub, Stack Exchange, Hacker News, npm, BOE and OpenStreetMap Nominatim.
Use the [public Nominatim service](https://operations.osmfoundation.org/policies/nominatim/) only for explicit,
interactive place queries, with attribution, caching, one concurrent request and at most one request per second
for the installation. No autocomplete or background geocoding. DuckDuckGo HTML and optional SearXNG are the two
engine adapters. The chain records failures, blocks, timeouts and empty results separately. A DuckDuckGo 202
challenge counts as a block. Never solve captchas. A blocked chain reports its condition to the user.

Redis limits and daily budgets apply across the installation because organizations share an egress address.
Cached answers, learned order, cooldowns and engine statistics stay organization-specific. The Spanish check is
an administrator-triggered job using 50 fixed questions, at most two in flight, scoring the first five results.
No automatic evaluation traffic. Keyed search providers, the NEEDLE prior, paid search and `ddgs` are deferred.
Hosted search for bots requires per-turn audit and taint evidence before it can be reconsidered.

### Reading and evidence

Outbound model- or provider-selected destinations use `lib/egress.ts` at each hop. Upgrade HTTP to HTTPS or return
`insecure_http`. Enforce robots rules, a five-redirect limit and bounded bodies of 5 MiB, or 20 MiB for PDF.
The API supervises a short-lived child without network or filesystem permissions for document parsing, with
Defuddle in synchronous mode, linkedom, Readability and unpdf. No mandatory browser service. The second pass
can use an authorized bot's unsigned sandbox browser. GitHub raw content, X oEmbed at `publish.x.com` and dated
Wayback snapshots have explicit paths. Treat pages, titles, snippets and notes as untrusted data.

Use BM25 by default. One query can accumulate ranked passages from recent reads of the same question in the
same scope. Three targets per call and two passages per domain take priority over filling eight to twelve slots.
An unranked single-page read preserves page order. Source identifiers such as `S1` are local to one bot turn,
research task or AI generation. Public source records use tenant RLS. Only a scope-owning route can resolve the
scope key. There is no public source listing. Audit contains identifiers, outcomes, counts and origins only.

### Workspace search

Keep `GET /api/v1/search` as the palette overview. Preserve the message, channel and people routes. Additional
kind routes return hits, an opaque cursor and meaning availability. The palette shows Best matches once, across
kinds, and keeps AI chats and agent chats after channels. The results page provides kind and date filters.

Word search uses PostgreSQL full text, with trigram matching for people and channels. Install pgvector 0.8 or
newer in `public` during superuser bootstrap. The migration checks the version before DDL. Compose and ephemeral
tests use digest-pinned PostgreSQL 18 with pgvector and retain the existing major version and volume layout.
Tenant RLS applies to every new table. Restrictive owner policies additionally protect personal documents and
chunks. The API obtains the readable set before retrieval and rechecks live revisions and permissions after
ranking. Work Zone sessions are excluded. The same rules apply to keyword, semantic and paged queries.

A posted or edited message enqueues embedding work through its in-transaction chat observer. A one-minute sweep
discovers ready attachments, saved files, cards and memory files, then pages through missing work. This gives
one minute of discovery latency plus queue processing time. Jobs carry IDs and model/cursor information only.
An owner resolver works only in the appropriate worker context. Foreign keys, invalidation triggers, fresh
revision checks after row locks and live parent checks prevent deleted, detached or edited content resurfacing.

The `ml` profile runs two optional Text Embeddings Inference services. We chose this over embedding an ONNX model
in every API process. Default models are multilingual E5 small and the multilingual mMARCO MiniLM cross-encoder.
Keep the current model identity with each vector and zero-pad shorter vectors to 1,024 dimensions in `halfvec`.
Use cosine similarity above 0.35 to discard unrelated neighbors. This starting threshold is tested with the
offline vocabulary and needs measurement when operators change models. Fuse up to 50 candidates per list with
reciprocal rank fusion (k = 60) and optionally rerank the leading 30. The reader shares this reranker. Both
clients bind only to fixed operator URLs and decline redirects. Outages retain word search and lexical ordering.
**Settings → Search** uses `provider.manage`. A rebuild preserves usable rows until their replacements arrive.

In bot turns the readable set intersects the permission of the requester, bot and delivery audience.
`ocw_search`, `ocw_recall` and `ocw_memory_search` must follow the actual registered tool contracts.
File results taint a turn. Memory flagged as outside content and messages from tainted turns, imports and
automation items carry the same mark through active return turns. Ordinary human messages and cards alone do
not taint. Hidden matches never contribute a snippet or identifying metadata.

### Deep research

A research run is a long bot task with a dedicated child record and a fixed question, requester and budget.
Only its scheduled controller receives task source IDs or submits a plan, notes and the report. The first
plan has two to five questions. Research up to three at a time, reflect on contradictions and gaps, and
continue pending questions in order. Each note refers to a one-based question number and an actually read
source. Check the quote against the cached body, normalizing only typography and whitespace. Retrying the same
note is idempotent. Bound the accumulated findings by the report's text budget.

| Depth | Turns | Searches | Page reads | Minutes |
| --- | ---: | ---: | ---: | ---: |
| Quick | 4 | 3 | 6 | 2 |
| Standard | 8 | 6 | 12 | 3 |
| Deep | 30 | 20 | 40 | 15 |

An administrator may lower these values. Each query in a batch consumes one search. Stop, elapsed time, turn
limits or exhausted search/read budgets cause a deterministic partial report from checked notes with open
questions listed. A report contains Summary, Findings, Contradictions, Unresolved and server-generated Sources.
The server removes supplied links, numbers valid citations by first appearance, marks failed quotes and downgrades
unsupported verification. It posts the canonical text and tries to attach the same Markdown. A storage failure
leaves the posted message readable. The task card updates through existing events. No new realtime event type.
Report metadata belongs to the task contracts and is projected only on authorized chat message reads.

## Consequences

The web UI consumes shared contracts over HTTP. The four integrated scenarios are `internal-search` (palette and
results), `web-research` (bots and AI chats), `deep-research` and `search-settings` (both settings pages).
The page specifications govern wording and order, including “Working”, six visible plan rows before “Show more”
and the budget meters. Settings progress uses polling. Tests capture server-off and unavailable-service views
by modifying the relevant field on an authorized test response. API tests separately exercise actual off and
unavailable configurations. All provider fixtures require explicit non-production loopback mappings.
On a fresh install an engine may block a general or news query even when specialist sources still work.
See [installation and upgrade instructions](../INSTALL.md) and the phase's deferred-items record.
