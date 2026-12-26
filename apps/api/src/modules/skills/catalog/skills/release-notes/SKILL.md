---
name: release-notes
description: Writes user-facing release notes from a change list, grouped by kind, benefit first, with known issues and any action users must take; use it when a version or a batch of changes ships.
version: 1.0.0
---

# Release notes

Turns a list of merged changes, tickets or a changelog into notes users actually read: changes grouped by kind, each
written from the user's point of view with the benefit first, plus known issues and anything users must do.

## When to use

- When a version, a monthly batch or a notable single feature ships to customers or internal users.
- When engineering has a technical changelog and the people using the product need a readable version.
- When a change alters behaviour users rely on and needs a clear heads-up.
- Not for announcing a big launch with positioning and campaign work: the product launch skill fits that. Not for an
  internal company announcement about a policy or organisation change: use the internal announcement skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The raw change list: ticket titles, merged changes or a changelog.
2. The audience: end users, administrators, developers using an interface, or internal teams.
3. The version name or number and the release date.
4. Known issues, limits, or features released to only some users (by plan, region or flag).
5. Any change that needs action: a setting to review, a deprecated feature, a migration.

If the audience is unknown, write for end users and put administrator details in a separate section.

## Method

1. Filter the change list. Drop pure internal work (refactors, test changes, dependency bumps) unless it changes
   something users notice, such as speed, reliability or a supported version. Merge tickets that describe one
   user-visible change.
2. Group what remains: New, Improved, Fixed, and, when needed, Changed (behaviour that works differently) and Removed
   or deprecated. Put Changed and Removed near the top when they require action; surprises cause more support load than
   missing features.
3. Write each item benefit first, then the what: "Find invoices faster: search now matches customer names and amounts."
   Use the words of the interface (button labels, menu names) exactly, and the verbs users use, not internal project
   names.
4. Make fixes concrete without blame or jargon: describe the symptom users saw ("Exports with more than 10,000 rows no
   longer stop part-way"), not the cause in the code.
5. For anything requiring action, say what, by when and what happens if nothing is done. Give the path through the
   interface in words ("Settings, then Security").
6. Mark availability for partial releases: which plans, roles, platforms or regions get it, and whether it is rolling
   out gradually.
7. Write known issues honestly: the symptom, who is affected, the workaround, and when a fix is expected if known.
8. Order items within each group by how many users notice them. Keep each item to one or two sentences; link-worthy
   detail goes to a help article named in words.
9. Write a two-line headline summary of the release for people who read nothing else.

## Quality checks

- [ ] Every item starts with the user benefit or the symptom fixed, not the implementation.
- [ ] No internal project names, ticket numbers or code terms remain, unless the audience is developers.
- [ ] Every change that needs action says what, by when and the consequence of doing nothing.
- [ ] Partial availability (plan, role, region, gradual rollout) is stated where it applies.
- [ ] Known issues include a workaround or say none exists.
- [ ] Interface labels match the product exactly.
- [ ] The headline summary is two lines or fewer.

## Output format

```markdown
# ‹Product› ‹version› - ‹date›

‹Two-line summary of the release.›

## Action needed
- **‹What to do›** by ‹date›: ‹why, and what happens if nothing is done›

## New
- **‹Benefit›:** ‹what it is and where to find it›. ‹Availability, if partial›

## Improved
- **‹Benefit›:** ‹what changed›

## Changed
- **‹Behaviour›:** ‹before → now, and why›

## Fixed
- ‹Symptom users saw› no longer happens.

## Known issues
- ‹Symptom› for ‹who›. Workaround: ‹steps or "none yet"›. Fix expected: ‹date or "being investigated"›
```

If the audience is administrators or developers, add an `## For administrators` or `## For developers` section after
Fixed with settings, permissions or interface changes.
