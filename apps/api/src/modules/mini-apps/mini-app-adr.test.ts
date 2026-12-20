import { readFileSync } from "node:fs";
import { MiniAppOperation, miniAppLimits } from "@ocw/contracts";
import { expect, it } from "vitest";

it("documents the enforced renderer vocabulary, isolation boundary and measured limits", () => {
  const adr = readFileSync(new URL("../../../../../docs/adr/0073-mini-apps.md", import.meta.url), "utf8");
  for (const value of [
    "Status",
    "Date",
    "Context",
    "Decision",
    "Consequences",
    "A1",
    "A2",
    "A3",
    "OCW_APP_VIEWER_ORIGIN",
    "OCW_APP_PUBLIC_ENABLED",
    "server_apply",
    "MessageChannel",
    "Files",
    "TLS",
    ...MiniAppOperation.options.map((op) => (op === "count" || op === "export" ? op : "ocw.db." + op)),
    "ocw.db.unsubscribe",
  ])
    expect(adr).toContain(value);
  for (const n of [
    miniAppLimits.rows,
    miniAppLimits.subscriptions,
    miniAppLimits.calls,
    miniAppLimits.sourceBytes,
  ])
    expect(adr).toContain(String(n));
});
