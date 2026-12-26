---
quick_id: 261226-cgc
status: in-progress
date: 2026-12-26
adr: 0133
---

# Claude Code and Codex start in Git folders on a Mac

Owner report: Claude Code and Codex sessions fail in a project on his own Mac with "process exited with code 125".

## Cause

The macOS checkout guard retires when the adapter starts a program that belongs to root, or one that ends before the
guard can read it. The real CLIs did this in 8 of 8 runs in an empty Git folder.

## Tasks

1. Failing tests for both cases, and one that proves a detached writer still keeps the folder reserved.
2. `main.c`: watch root children, accept a child that is already gone, follow the children of a new child.
3. Rebuild and pin the four service binaries with the recipe of 09-38.
4. ADR-0133.
