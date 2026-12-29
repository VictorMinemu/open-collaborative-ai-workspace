# Phase 36: Mini apps made by talking — Context

**Design approved:** 2026-12-29, with every recommended option. The decision and threat model are in
[ADR-0173](../../../docs/adr/0173-mini-apps-made-by-talking.md). No open questions.

## Goal

Anyone can ask their agent or a Work Zone session for an app, use it at once with live shared data, share it, keep
changing it by talking, and have their agent prepare work from what others write in it every night.

## Decisions

- **D-01** Apps are the author's own HTML, CSS and JavaScript in a sandboxed frame without network, on the
  installation's own address. No second domain.
- **D-02** Publish by reach: private and shared with people or an own team, at once; whole company, one administrator;
  no public links for these apps.
- **D-03** No confirmation inside the app's own data. Anything that leaves the app keeps its own rule.
- **D-04** Night investigation is authorized once, when the automation is created, and is read-only by construction.
- **D-05** Start and Discard are one tap in the morning list, with the full prompt readable there. An agent never starts.
- **D-06** Tandem writes the state of the work beside the row. The app cannot.
- **D-07** Separate tables and module. The declarative pipeline, its routes and its replies do not change.
- **D-08** Installed clients: nothing new in a closed list they parse. New data uses new routes with tolerant readers.
- **D-09** 1,000 apps per organization, 50,000 rows per app, photos and files on rows, 200 versions.

## Delivery

Each part is one pull request to `staging`.

| Part | Plan | Result |
| --- | --- | --- |
| 1 | 36-01 | The screen works; the agent creates, changes and opens private apps |
| 2 | 36-02 | Sharing, live data, photos and files |
| 3 | 36-03 | The same from Work Zone |
| 4 | 36-04 | The night loop and the morning list |
| 5 | 36-05 | Connectors inside apps |

## Evidence

Isolation was tried before planning in Chromium 156, WebKit 27.2 and Firefox 157: 24 ways out, none left open with the
barriers of ADR-0173. Without them WebRTC leaks in every engine and `preconnect` leaks in WebKit. Electron is checked
in 36-01.
