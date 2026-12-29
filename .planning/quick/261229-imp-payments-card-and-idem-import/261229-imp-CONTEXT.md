# Context

Point 24 of the 2026-12-28 review. The coordinator accepted the proposal and released two parts of it.

**Decided**

- HR stays out of the inbox's in-place decisions. The inbox only explains the request and links to the page that decides.
- A viewer who may not read HR gets neither the data nor the link. The server decides both.
- Import keeps its bounded child process, the review step, Undo and the outside-content flag.
- What does not fit in an import is counted and shown, never dropped silently.

**Found while planning:** every HR approval kind ends on the same review page with no way out, not only the month. They all
get the link, from the same headline field.

**Out:** files that are not text, Windows, screen control. No migration, no ADR.
