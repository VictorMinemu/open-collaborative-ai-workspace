---
id: 261228-pcc
type: quick
date: 2026-12-28
---

A pairing code can be copied, selected and pasted, or opened in the browser ready to approve (meeting 2026-12-28, point 3).

- Cause: the onboarding page polls every 500 ms and rewrote `#pair-code` each time, which dropped the selection. There was
  no Copy button. In Add device, `maxLength={9}` cut a pasted code that carried a space.
- Desktop: write a text only when it changes. **Copy** and **Open in browser** beside the code. The page sends only
  `copy` or `open`; main takes the code from its own waiting request and the address from its own config.
- Web: the field accepts a pasted code with spaces, any dash or lower case. No approval change: the browser opens the
  existing `?pair=` review (ADR-0033) and a person approves.
- Test first: `e2e/pairing-code.e2e.ts` (real Electron, local fake API), `enroll.test.ts`, `ipc.test.ts`,
  `device-pairing.test.ts`, `pair-approve-dialog.test.tsx`.
