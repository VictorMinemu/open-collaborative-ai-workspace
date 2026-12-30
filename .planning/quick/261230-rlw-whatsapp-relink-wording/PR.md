## fix(openclaw-channel): the agent says linking WhatsApp again may or may not bring older messages (ADR-0196)

Follows #267 (ADR-0190), now on staging.

The personal agent's fixed status sentence said "Linking WhatsApp again does not bring older messages back", while the
link screen says linking again *may* bring them. WhatsApp decides what it sends after a new link, so neither side can
promise it.

- `apps/openclaw-channel/src/whatsapp-tools.ts`: the sentence is now "Linking WhatsApp again may or may not bring older
  messages back: never promise it and never suggest it as a fix."
- ADR-0196 supersedes that one sentence of ADR-0190 (accepted, not edited).
- The screen copy (`picker.noHistoryBody`, EN/ES) is unchanged; it already says "may".

### Tests

- `whatsapp-tools.test.ts` expects the new sentence (failed first against the old one).
- `pnpm exec vitest run --project unit apps/openclaw-channel/src packages/contracts/src/product.test.ts`: 1,717 passed on staging a84f2a4f3.
