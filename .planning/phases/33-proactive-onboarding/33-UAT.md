---
status: testing
phase: 33-proactive-onboarding
source: [33-VERIFICATION.md, 33-REVIEW-FIX.md]
started: 2026-12-28T00:00:00Z
updated: 2026-12-28T00:00:00Z
---

## Current Test

number: 1
name: Visual review of the onboarding hero and the interview tray fog
expected: |
  The screenshots in /Users/victor/.t3/userdata/attachments/ocw-33-screens/ (0033-*) look finished in light and dark
  at 360, 390, 768 and 1440: the fog is rich but calm, the panel text is readable, and nothing overlaps or crops.
  The tray fog in the agent chat is visible but subtle.
awaiting: user response

## Tests

### 1. Visual review of the onboarding hero and the interview tray fog
expected: The 0033-* screenshots look finished in light and dark at every width; nothing overlaps; the tray fog is subtle but visible.
result: [pending]

### 2. Fog performance trace
expected: Chrome Performance recording of /agent at 360×640 with 4× CPU slowdown shows no Layout or Paint on `.ocw-fog` after the entry fade, at 55 fps or more.
result: [pending]

### 3. One interview with a real model
expected: |
  The agent asks which tools you use first, offers to connect them, reads only what you consent to, asks about your
  day, proposes voices per channel and audience, asks boundaries and when it may reach you, proposes the ten-section
  profile (shown whole when built from outside content; Save waits for "I've read every line"), and after Save
  delivers one real result, at most three follow-ups and a day-7 check-in offer.
result: [pending]

### 4. Focus after a refused create (WR-07)
expected: When the create is refused (agent limit or permission), the panel switches, the sentence is announced once and focus lands on the panel title.
result: [pending]

## Summary

total: 4
passed: 0
issues: 0
pending: 4
skipped: 0
blocked: 0

## Gaps
