---
name: design-handoff
description: Prepares a design handoff for engineering with specs, every state including loading, empty and error, edge cases, responsive behaviour, accessibility notes such as contrast and focus order, and open questions; use it before a design goes into development.
version: 1.0.0
---

# Design handoff

Prepares the package engineers build from: what each screen and component is, how it behaves in every state and size,
what happens at the edges, what accessibility requires, and which questions are still open, so nobody has to guess.

## When to use

- A design is approved and about to be estimated or built.
- A developer keeps asking the same questions about a feature, or shipped screens differ from the design.
- Not for the brief at the start of the work: use the design brief skill. Not for reviewing an existing flow: use the
  UX review skill. Technical architecture belongs in the technical design skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The screens and components in scope, with a description or export of each design.
2. The design system in use, and which components are new or changed.
3. The data behind the screens: what comes from where, maximum lengths, what can be missing.
4. Target platforms, breakpoints and supported browsers or devices.
5. The accessibility level the product commits to and any known gaps.

If breakpoints are not defined, propose the design system's own or a common set (small phone, tablet, desktop) and
flag it as an assumption.

## Method

1. Map the scope. List each screen and flow with its entry points and exits, and each component with "existing",
   "changed" or "new". Reuse existing components wherever possible and say explicitly where a design departs from the
   system and why.
2. Specify with tokens, not raw values: colour, type, spacing and radius from the design system's names, so the build
   follows the system when it changes. Give raw values only for new tokens, and propose their names.
3. Cover every state for every component and screen: default, hover, focus, active, disabled, loading (with a skeleton
   or spinner and what stays usable), empty (first use and no results), error (field, form and page level), success,
   partial data and offline where relevant. A state not designed will be improvised.
4. List edge cases from the data: the longest and shortest realistic text, missing images, a name that does not fit,
   zero, one and many items, very large numbers, long translations, slow network, permission denied, two people
   editing at once. Say what the design does in each: truncate with a tooltip, wrap, hide, paginate.
5. Describe responsive behaviour per breakpoint: what reflows, stacks, hides or moves into a menu, minimum and maximum
   widths, and how touch targets grow on touch screens (at least about 44 by 44 points is a common target).
6. Write accessibility notes: text contrast of at least 4.5 to 1 for normal text and 3 to 1 for large text and interface
   controls (the common AA level), focus order through the screen, visible focus styles, labels for every field and
   icon-only button, announcements for dynamic changes, keyboard access for every action, motion that respects the
   reduced-motion setting, and alternative text for meaningful images.
7. Define interactions: transitions with their duration and easing tokens, what triggers validation (on leaving a
   field, on submit), what is saved automatically, and what needs confirmation.
8. Collect open questions with an owner and a date, and mark what can be built now and what waits for an answer.
   Offer a short walk-through with the engineers before estimates and agree how design review happens during the build.

## Quality checks

- [ ] Every component is marked existing, changed or new, and departures from the design system are explained.
- [ ] Specs use design system token names, with raw values only for proposed new tokens.
- [ ] Loading, empty and error states exist for every screen and component that loads or accepts data.
- [ ] Edge cases cover long and missing content, zero, one and many items, and permission or network failures.
- [ ] Responsive behaviour is stated for each breakpoint in scope.
- [ ] Accessibility notes include contrast, focus order, labels and keyboard access.
- [ ] Every open question has an owner and a date, and blocked parts are marked.

## Output format

```markdown
# Design handoff - ‹feature› - ‹date›

## Scope
| Screen or component | Status | Entry and exit | Notes |
|---------------------|--------|----------------|-------|
| ‹name› | ‹existing/changed/new› | ‹from, to› | ‹departure from the system and why› |

## Specs
- Tokens used: ‹colour, type, spacing names›
- New tokens proposed: ‹name = value›

## States
| Component | Default | Loading | Empty | Error | Success | Disabled | Other |
|-----------|---------|---------|-------|-------|---------|----------|-------|
| ‹component› | ‹ref› | ‹behaviour› | ‹copy and action› | ‹message and placement› | ‹feedback› | ‹when› | ‹partial, offline› |

## Edge cases
| Case | Behaviour |
|------|-----------|
| ‹longest name, no image, 0 items, permission denied› | ‹truncate, wrap, hide, message› |

## Responsive behaviour
| Breakpoint | Changes |
|------------|---------|
| ‹small phone, tablet, desktop› | ‹reflow, stack, hide, menu› |

## Accessibility
- Contrast: ‹pairs checked and ratios›
- Focus order: ‹sequence›
- Labels and announcements: ‹notes›
- Keyboard: ‹actions and keys›

## Interactions
- ‹trigger› - ‹behaviour, duration token›

## Open questions
| Question | Owner | Due | Blocks |
|----------|-------|-----|--------|
| ‹question› | ‹role› | ‹date› | ‹part blocked or "nothing"› |
```
