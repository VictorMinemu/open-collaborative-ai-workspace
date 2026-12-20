import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const guide = "operations/chat-meetings-usage-and-mobile.md";
test("installation links the published operator guide and its decision", () => {
  const install = readFileSync("docs/INSTALL.md", "utf8");
  assert.ok(install.includes(`](${guide})`));
  const operations = readFileSync(`docs/${guide}`, "utf8");
  assert.ok(operations.includes("](../adr/0075-chat-meetings-usage-and-mobile.md)"));
});
test("the self-hosted fallback and each operational limit are explicit", () => {
  const doc = readFileSync(`docs/${guide}`, "utf8");
  for (const required of [
    "OCW_INCOGNITO_REVIEWS",
    "30 minutes",
    "32 entries",
    "16 KiB",
    "64 KiB",
    "provider",
    "proxy",
    "local fonts",
    "independent copy",
    "Plaud",
    "account",
    "source revision",
    "16 kHz",
    "300 seconds",
    "24 parts",
    "two hours",
    "30 days",
    "24 hours",
    "T−15",
    "T−10",
    "snooze",
    "digest",
    "revocation",
    "aggregate",
    "unknown price",
    "daily",
    "foreground",
    "consent",
    "APNs",
    "FCM",
    "SecretReference",
    "OCW_NATIVE_APNS",
    "OCW_NATIVE_FCM",
    "dev.ocw.mobile",
    "15 minutes",
    "30 days",
    "unknown outcome",
    "Open the app to check your inbox.",
    "Disable",
    "Rollback",
    "Re-enable",
    "self-hosted",
    "No external accounts",
    "pending",
  ])
    assert.ok(doc.toLowerCase().includes(required.toLowerCase()), required);
  assert.doesNotMatch(doc, /(?:BEGIN [A-Z ]*PRIVATE KEY|Bearer [A-Za-z0-9]{10}|\/Users\/|file:\/\/)/u);
});
test("the optional integrations can be omitted from the isolated run", () => {
  const script = readFileSync("scripts/e2e-isolated.sh", "utf8");
  assert.match(script, /OCW_CHMU_NO_PROVIDERS/u);
  assert.match(script, /OCW_INCOGNITO_REVIEWS=""/u);
  assert.match(script, /OCW_WHISPER_URL=""/u);
  assert.match(script, /unset FAKE_MODEL_CAPTURE_DIR/u);
});
