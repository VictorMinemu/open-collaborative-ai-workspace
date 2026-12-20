# 07.28 · Decisions outside this phase

Decisions D-03, D-04, D-13, D-14, D-23, D-55 and D-56 in [the phase context](07.28-CONTEXT.md) govern this list. See [ADR-0064](../../../docs/adr/0064-unified-search-and-web-research.md).

- **Hosted and paid providers.** Bots use the server's search and reading tools. A hosted bot search would require evidence of equivalent isolation, accounting and revocation. Keep existing hosted AI chat choices under the existing model policy. Do not add a deep research task to AI chats.
- **Additional provider layers.** Keyed sources such as Keenable, Linkup, Exa, Tavily, Firecrawl and You.com and paid sources such as Parallel, Perplexity and Brave would require a separate owner decision, a secret reference, per-provider usage accounting and a monthly cap. The NEEDLE prior rates providers in that set. It has no weight in the current ordering.
- **Scraping and transcripts.** Do not add a `ddgs` service, challenge bypass or YouTube transcription. Blocked and unavailable outcomes remain visible. A user can use a permitted browser for an individual eligible page.
- **Specialized sources.** INE, EUR-Lex, Wikidata and CENDOJ require separate response fixtures, terms and rate checks before any adapter ships. Retain the BOE implementation for Spanish legislation.
- **Operations.** An operator reviews SearXNG image revisions. No automatic image update belongs to this phase. The optional model profile requires a real model download and a separate hardware quality check. Offline fixtures exercise wiring, authorization, fallback and deterministic ranking only.
- **PDF dependency.** Keep extraction in the supervised worker. Revisit a move to unpdf 3 after testing its worker imports, memory ceiling and text output against the existing corpus.
- **External clients.** The OCW MCP server for external applications belongs to the later connector phase. Bot calls continue through the Agent Channel API.
