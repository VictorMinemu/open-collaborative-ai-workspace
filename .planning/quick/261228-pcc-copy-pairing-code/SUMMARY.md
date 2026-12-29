---
quick_id: 261228-pcc
date: 2026-12-28
status: complete
---

# Summary: a pairing code can be copied

- **Cause**: the onboarding page rewrote the code every 500 ms, so a selection vanished; there was no Copy button.
- **Desktop**: Copy (visible "Copied" and an announced status) and **Open in browser**, which opens
  `/settings/devices?pair=<code>`. A person still approves there. Main supplies the code and the address from its own
  waiting request; the page sends only `copy` or `open`. Same window for onboarding, upgrade and lost key.
- **Hidden parts were visible**: `.btn` and `.field` overrode `[hidden]`, so an empty code, "Cancel request" and
  "Request pairing" always showed. Fixed in the same stylesheet.
- **Contrast**: the primary button matches the web dark theme again (white text was 3.4:1).
- **Web**: Add device no longer cuts a pasted code at 9 characters and accepts spaces, any dash and lower case.
- The review dialog's code has no Copy button on purpose: it is there to be compared.

## Checked

- `e2e/pairing-code.e2e.ts`: real Electron on macOS with a local fake API; failed first (selection lost), then passed.
- 198 focused tests, typecheck of contracts, desktop, web, api and local-runtime, Biome and `pnpm guard`.
- Paste of five spellings in Chromium with the real component at 1440 and 390.
- Not run: `pnpm verify` (coordinator), web E2E on a stack, Windows and Linux.
