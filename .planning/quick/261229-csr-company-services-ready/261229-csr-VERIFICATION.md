# 261229-csr: verification

| Truth | Evidence |
| --- | --- |
| Offered and callable with no permission stored | `company-services.int`: offer, read and approved change, proxied and in the cell |
| Audience and organization hold | `company-services.int`: outside the audience (also mid-turn), another organization |
| Switched off stays off until a tap | `company-services.int`, `connect-use.int`; a yes never widens a shorter list or stored permissions |
| A change always asks | `company-services.int`, misleading read-only names included |
| Team bots and unattended work unchanged | `company-services.int`: at delivery and at call time |
| Room for tools | `company-services.int`: chosen tools first, services the owner may not use last |
| The card says the source; nobody is asked without need | `connect-view`, `connect-card`, `connect-widgets`, `catalog.int`, `connect-audience.int` |

An independent review by reading found two medium and three low issues. Four were fixed with a failing test first. The
fifth, that a stored permission follows its older rules, is stated in ADR-0182.

**Not run:** `pnpm verify`, the Playwright specs (three specs, a helper and a proof script edited, only typechecked), a Docker stack, a real OpenClaw cell
and real accounts.
