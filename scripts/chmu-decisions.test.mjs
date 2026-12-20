import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("ADR-0075 narrows its exceptions, preserves authority and sets expiry", () => {
  const doc = readFileSync("docs/adr/0075-chat-meetings-usage-and-mobile.md", "utf8");
  for (const item of [
    "Status",
    "Date",
    "Context",
    "Decision",
    "Consequences",
    "ADR-0018",
    "ADR-0069",
    "30 minutes",
    "30 days",
    "24 hours",
    "A1",
    "A2",
    "A3",
    "A4",
    "ai_usage_records",
    "automation.tick",
    "app.insert_notice",
    "owner",
    "first-party",
    "processing",
    "consent",
    "no content",
  ])
    assert.ok(doc.includes(item), item);
});

test("the published scope and contributor rules distinguish ordinary history from reviewed, volatile text", () => {
  const prd = readFileSync("docs/prd/PRD.md", "utf8");
  const agents = readFileSync("AGENTS.md", "utf8");
  const scope = prd.split("#### Private conversations, meetings and usage")[1]?.split("\n---")[0] ?? "";
  const row =
    agents
      .split("<!-- GSD:")[0]
      .split("\n")
      .find((line) => line.startsWith("| Private processing, meetings and usage |")) ?? "";
  assert.ok(agents.trimEnd().split("\n").length < 200);
  for (const [body, relative] of [
    [scope, "../adr"],
    [row, "docs/adr"],
  ]) {
    assert.ok(body.includes(`[ADR-0075](${relative}/0075-chat-meetings-usage-and-mobile.md)`));
    assert.match(body, /ordinary (?:chat )?history/iu);
    assert.match(body, /reviewed endpoint/iu);
    assert.match(body, /30 minutes/u);
    assert.match(body, /confirm[^.]*audience/iu);
    assert.match(body, /historical aggregates/iu);
    assert.match(body, /authenticated (?:mobile |phone )?inbox/iu);
    assert.match(body, /optional (?:mobile |phone )?alerts/iu);
  }
  assert.match(scope, /provider retention/iu);
  assert.match(scope, /cannot reconstruct/iu);
  assert.match(scope, /without (?:a )?push provider/iu);
});
