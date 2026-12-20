# ADR-0108 · Tool approvals on legacy devices during the 0.7 transition

**Status** Accepted

**Date** 2026-12-20

Amends the consequences of [ADR-0104](0104-temporary-legacy-device-admission.md).

## Context

ADR-0104 admits an `unbound` device (a v0.6.8 `ocwd_` token) and lets it run owner sessions and prompts. It kept tool approvals signed-only: `work_approvals.device_generation` had to be greater than zero. An unbound device has generation 0, so the API dropped every `approval.requested` it sent. The runtime then waited for an answer that never came. A session in the default mode stayed "running" with nothing to approve, and only a mode that never asks (Auto, full access) worked.

A headless Linux service cannot upgrade to a signed identity yet ([ADR-0100](0100-linux-service-device-provider.md) is Proposed). The transition is therefore the only way to use such a host.

## Decision

An approval from an unbound device is recorded at generation 0, exactly like a signed one at its own generation:

- `approvalTurn` accepts generation 0 only when the device row is `unbound`. A bound device always has generation 1 or more.
- `work_approval_attempt_ck` allows `device_generation >= 0`. The row still carries the prompt attempt, the device, the tool and the 10-minute deadline. The person still decides each call through the same route, and the device still receives a one-use `approval.resolve` that `work_command_admission` checks.
- "Allow for this session" answers only that call on an unbound device. A cached grant needs a generation the API can retire, and generation 0 never moves. The next call asks again.

Binding the device (ADR-0078 `upgrade`) moves it to generation 1. No approval asked before the upgrade can answer a turn after it.

## Consequences

- Default-mode sessions work on legacy devices again. Each tool call that needs approval is asked and answered in the Work Zone.
- Session-wide allowances stay signed-only. Remove this exception with ADR-0104's transition mode.
