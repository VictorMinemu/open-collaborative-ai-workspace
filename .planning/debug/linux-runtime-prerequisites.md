---
status: resolved
trigger: "Claude Code could not start commands on an Ubuntu 24.04 Work Zone host."
---

## Current Focus

The Linux session reported missing bubblewrap, then socat, then a denied UID map. The host uses KVM and
Ubuntu's namespace restriction. The server installer does not prepare the CLI sandbox or a Word converter.
Host preparation now runs separately from the account-owned runtime installation (ADR-0033).

## Verification

An Ubuntu 24.04 container installed all five tools and refused to report readiness when the container
denied the non-root namespace probe. The packaged profile parsed successfully without loading it into the
host kernel. Scratch installer tests cover the profile retry, administrator policy preservation and repeat
installation. A live KVM host is still needed to confirm the operator's local policy.
