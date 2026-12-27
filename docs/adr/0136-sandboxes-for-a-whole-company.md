# ADR-0136 · Sandboxes and browsers for a whole company

**Status** Accepted. Amends ADR-0029.

**Date** 2026-12-26

## Context

An organization could run at most 100 sandboxes and 50 bot browsers at once, and started with 10 and 3. A company of
100 or 1,000 people, each with a personal agent, is past that.

A lower limit was hidden below it. ADR-0029 gives each bot a network for its shell and another for its browser, kept
until the bot is deleted. Docker's default address pools hold about 30 networks (measured on Engine 29: the 30th one is
refused with `all predefined address pools have been fully subnetted`). After some 14 bots, no other sandbox or browser
could start, whatever the settings said.

## Decision

- An organization may choose up to 1,000 sandboxes and 1,000 browsers at once. A new one starts with 40 and 20.
  Migration `20270101095000_sandbox_limits` moves the check and the column defaults. Saved limits do not change.
- sandboxd still lets Docker choose the subnet. When Docker answers that its pools are used up, sandboxd names one: a
  /28 of `198.18.0.0/15`, 8,192 in all. The range is reserved for benchmarking (RFC 2544), so it is nobody's network, and
  `@ocw/egress-policy` already refuses it as a destination. Docker refuses a subnet that overlaps another network, and
  sandboxd then tries the next.
- The networks keep every other property: internal, one bot and one kind each, labelled, and refused to every other bot
  through the subnets that Docker reports.

## Consequences

- The server's memory is now the real limit: a shell may use 1 GB and a browser 2 GB. Both stop on their own when
  idle (15 and 5 minutes), so what counts is how many are used at the same moment. A value above what the server holds
  lets it run out of memory. The settings page shows each container's size.
- There is one sandboxd per installation. Spreading containers over several servers needs another decision.
- Checked on a separate Docker Engine: 2,100 networks created past the exhausted pools without a failure, and one
  container attached to 390 of them. A thousand browsers in use at once has not been tested.
- The Work Zone's browser is not affected. It runs on each person's computer, one per session, without this limit.
