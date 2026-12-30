# 261230-pcs: a provider credential stays with its server

- Claude accounts of the pool reach bots only at Anthropic's address. A working Anthropic key with its own address
  serves the bots alone, and Settings › Account pool says so.
- A provider's scheme, host or port changes only with the key typed again (400 `api_key_required`). Everything else is
  saved as before. No migration; nothing is checked when a key is used.
- Decision: [ADR-0195](../../../docs/adr/0195-a-credential-stays-with-its-server.md).
- Tests (failing first): `agent-channel/cell-pool.int.test.ts`, `agent/providers-secret-ref.int.test.ts`; plus
  `lib/provider-address.test.ts`, the pool settings and the integration files that save a provider's address.
- Not run: `pnpm verify`, browser e2e.
