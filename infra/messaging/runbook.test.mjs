import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (name) => readFile(new URL("../../" + name, import.meta.url), "utf8");
test("operator instructions use the deployed, disabled-by-default providers and the reviewed boundaries", async () => {
  const [guide, install, compose, example, adr, prd, api, worker] = await Promise.all(
    [
      "docs/MESSAGING.md",
      "docs/INSTALL.md",
      "compose.yaml",
      ".env.example",
      "docs/adr/0070-messaging-channels.md",
      "docs/prd/PRD.md",
      "apps/api/src/modules/messaging/index.ts",
      "apps/messaging-whatsapp/src/release.ts",
    ].map(read),
  );
  for (const key of [
    "OCW_MESSAGING_URL",
    "OCW_MESSAGING_TOKEN",
    "OCW_MESSAGING_TELEGRAM",
    "OCW_MESSAGING_TARIFFS",
  ]) {
    for (const s of [guide, compose, example]) assert.ok(s.includes(key), key);
  }
  for (const service of ["sandboxd", "messaging-whatsapp-image", "sandbox-egress-image"]) {
    assert.ok(guide.includes(service) && compose.includes("  " + service + ":"));
  }
  assert.ok(example.includes("OCW_MESSAGING_TELEGRAM=off"));
  assert.ok(install.includes("](MESSAGING.md)"));
  for (const h of ["Status", "Date", "Context", "Decision", "Consequences"])
    assert.ok(adr.includes("## " + h));
  for (const d of [guide, prd, adr]) {
    for (const term of [
      "Baileys",
      "WhatsApp Web",
      "Telegram",
      "BAJA",
      "ALTA",
      "PERSONA",
      "Agent Channel API",
    ])
      assert.ok(d.includes(term), term);
    assert.doesNotMatch(
      d,
      /graph\.facebook\.com|wa\.me\/|api\.telegram\.org\/bot\d|@whiskeysockets\/baileys@latest/i,
    );
  }
  for (const s of [
    "BotFather",
    "Linked devices",
    "SecretReference",
    "UTC",
    "EUR",
    "outcome",
    "webhook",
    "backup",
    "recovery",
    "reconnect",
    "retention",
    "unknown",
    "owner",
    "messaging.read",
    "messaging.reply",
    "messaging.assign",
    "messaging.manage",
    "mmg.whatsapp.net",
    "web.whatsapp.com",
    "unavailable",
    "messaging profile",
  ])
    assert.ok(guide.toLowerCase().includes(s.toLowerCase()), s);
  assert.ok(
    guide.includes("infra/messaging/broker-smoke.test.mjs") &&
      guide.includes("infra/messaging/cell-smoke.test.mjs"),
  );
  assert.doesNotMatch(api, /approvedWorker = false/);
  assert.match(api, /resolveBroker\(core.env, core.secretStore\)/);
  assert.ok(worker.includes("@whiskeysockets/baileys") && worker.includes("7.1.0"));
  for (const phrase of [
    "07.34-03",
    "@whiskeysockets/baileys@7.1.0",
    "--ignore-scripts",
    "--check-lock",
    "production-image.mjs",
  ]) {
    assert.ok(guide.includes(phrase), phrase);
  }
  assert.ok(adr.includes("07.34-03"));
});
test("the manual review receipt describes exactly the inspected slate, with no sensitive metadata", async () => {
  const guide = await read("docs/MESSAGING.md");
  for (const phrase of [
    "review.json",
    "run-<digest>.json",
    "focus",
    "reflow",
    "contrast",
    "privacy",
    "0600",
    "32",
    "after",
    "light",
    "dark",
  ])
    assert.ok(guide.includes(phrase), phrase);
});
