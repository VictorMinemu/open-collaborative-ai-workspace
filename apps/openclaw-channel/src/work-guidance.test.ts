import { expect, it } from "vitest";
import { autonomyGuidance } from "./autonomy-guidance.js";
import { briefGuidance, workGuidance } from "./work-guidance.js";

it("gives agents executable, schema-valid examples in both languages", async () => {
  const { readWidget } = await import(
    new URL("../../../packages/contracts/src/chat-widget.ts", import.meta.url).href
  );
  for (const q of ["my statistics", "mis estadísticas"]) {
    const text = workGuidance(q);
    const examples = text.split("\n").filter((line) => line.startsWith("{"));
    expect(examples.length).toBeGreaterThanOrEqual(5);
    for (const example of examples)
      expect(readWidget(`\x60\x60\x60ocw-widget\n${example}\n\x60\x60\x60`), example).toBeTruthy();
    expect(text).toContain("never rank");
    expect(text).toContain("mail client");
  }
  expect(briefGuidance("Review", "accepted")).not.toContain("ocw-widget");
});

it("sends through a connected service when asked and never sends the person to their mail client", () => {
  for (const q of ["Email Sam that we moved the call", "Envía un correo a Nacho"]) {
    const connected = workGuidance(q, true);
    expect(connected).toContain("do it now with ocw_connector_call");
    expect(connected).toContain("runs it after they accept");
    expect(connected).toContain("Never say you cannot send");
    expect(connected).not.toContain("Never send or claim delivery");
    // Without a connector there is nothing to call: the editable draft stays the only path.
    const alone = workGuidance(q);
    expect(alone).not.toContain("ocw_connector_call");
    expect(alone).toContain("Never send or claim delivery");
  }
});

it("only teaches available workspace tools, including an edit after an earlier refusal", () => {
  const tools = ["ocw_automation_manage", "ocw_work_status", "ocw_work_zone_read", "ocw_work_zone_control"];
  const text = workGuidance("ok hazlo", true, tools);
  for (const tool of tools) {
    expect(text).toContain(tool);
    expect(workGuidance("ok hazlo")).not.toContain(tool);
  }
  expect(text).toContain("expectedVersion");
  expect(text).toContain("duplicate");
  expect(text).toContain("only when the tool says so");
  expect(text).toContain("empty result");
  expect(text).toContain("unavailable");
  expect(text).not.toContain("ok hazlo");
  // ADR-0150: recurring work goes through its tool when the turn has one.
  expect(text).toContain("teammate messages, new recurring work,");
  expect(workGuidance("ok hazlo", true, ["ocw_reminder_create"])).not.toContain(
    "messages, new recurring work,",
  );
});

it("a long task leaves the chat free, and a session's question is answered from it (ADR-0160)", () => {
  const start = workGuidance("lanza la sesión", true, ["ocw_start_work_zone"]);
  expect(start).toContain("this chat stays free");
  expect(start).toContain("then end your turn");
  expect(start).not.toContain("answer_approval");
  const control = workGuidance("sí, que lo instale", true, ["ocw_work_zone_control"]);
  expect(control).toContain("answer_approval");
  expect(control).toContain("Never answer a request they have not read here");
  expect(control).not.toContain("cannot answer a session");
  expect(workGuidance("hola")).not.toContain("this chat stays free");
});

it("does the work itself, researches first and sets Tandem up, only with what this turn offers (ADR-0161)", () => {
  const all = [
    "ocw_sandbox_exec",
    "ocw_browser_open",
    "ocw_connector_call",
    "ocw_start_work_zone",
    "ocw_settings",
  ];
  const text = workGuidance("hazlo", true, all);
  for (const tool of ["ocw_sandbox_exec", "ocw_browser_open", "ocw_settings"]) expect(text).toContain(tool);
  expect(text).toContain("Never hand them steps");
  expect(text).toContain("research first");
  expect(text).toContain("Skip the research for a small or obvious change");
  // Configuring is a tool now, not a line the person copies.
  expect(text).not.toMatch(/Configura \[|Set vacation to \[/u);
  // Nothing to act with: no promise that cannot be kept.
  const none = workGuidance("hazlo", false, []);
  expect(none).not.toContain("Never hand them steps");
  expect(none).not.toContain("research first");
  expect(none).not.toContain("ocw_settings");
  // One tool alone is named alone.
  const settings = workGuidance("hazlo", false, ["ocw_settings"]);
  expect(settings).toContain("You have Tandem's settings (ocw_settings).");
  expect(settings).not.toContain("research first");
});

it("turns 'tell me about important mail' into one watch, never a draft line (ADR-0157)", () => {
  const tools = ["ocw_automation_propose", "ocw_automation_manage", "ocw_connector_list"];
  for (const [ask, draft] of [
    ["Avísame de los correos importantes", "Propuesta: Vigila"],
    ["Tell me about important mail", "Proposal: Watch"],
  ] as const) {
    const text = workGuidance(ask, true, tools);
    expect(text).toContain("call ocw_automation_propose now with watch");
    expect(text).toContain("which connected service holds it");
    expect(text).toContain("watch.alertsPerDay");
    expect(text).not.toContain(draft);
    // Without the tool the written draft is still the only way.
    expect(workGuidance(ask)).toContain(draft);
    expect(workGuidance(ask)).not.toContain("ocw_automation_propose");
  }
});

it("tries other ways before it reports a failure, with what this turn has, and never past a no (ADR-0183)", () => {
  const all = ["ocw_sandbox_exec", "ocw_browser_open", "ocw_connector_call"];
  const text = workGuidance("cuánto facturamos", true, all);
  expect(text).toContain("up to three really different ways");
  expect(text).toContain("never something to get around");
  expect(text).toContain("never repeat it blind");
  expect(text).toContain("with code");
  // Only the ways this turn really has.
  const browser = workGuidance("mira esto", false, ["ocw_browser_open"]);
  expect(browser).toContain("up to three really different ways");
  expect(browser).not.toContain("ocw_sandbox_exec");
  expect(browser).not.toContain("with code");
  expect(workGuidance("hola")).not.toContain("really different ways");
  // Short: every private turn pays for it.
  const added = autonomyGuidance(all).filter((l) => /really different ways|with code/u.test(l));
  expect(added).toHaveLength(2);
  expect(added.join("\n").length).toBeLessThan(1_300);
});
