import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// The number floats to the next free one, so the ADR is found by its slug.
const SLUG = "-personal-whatsapp.md";
const adrs = readdirSync("docs/adr").filter((name) => /^\d{4}-.+\.md$/u.test(name));
const found = adrs.filter((name) => name.endsWith(SLUG));

function adr() {
  assert.equal(found.length, 1, `exactly one docs/adr/NNNN${SLUG} must exist, found ${found.length}`);
  return readFileSync(`docs/adr/${found[0]}`, "utf8");
}

/** The text on one line, so a sentence is found wherever the ADR wraps it. */
const prose = () => adr().replace(/\s+/gu, " ");

test("one accepted ADR records personal WhatsApp, under a number of its own", () => {
  const doc = adr();
  const number = found[0].slice(0, 4);
  assert.deepEqual(
    adrs.filter((name) => name.startsWith(`${number}-`)),
    found,
  );
  assert.ok(doc.startsWith(`# ADR-${number} · Personal WhatsApp`), "title");
  assert.match(doc, /^\*\*Status\*\* Accepted\./mu);
  assert.match(doc, /^\*\*Date\*\* \d{4}-\d{2}-\d{2}$/mu);
  for (const heading of ["Context", "Decision", "Consequences"])
    assert.match(doc, new RegExp(`^## ${heading}$`, "mu"), heading);
  const decisions = [...doc.matchAll(/^(\d{1,2})\. \*\*/gmu)].map((m) => Number(m[1]));
  assert.deepEqual(decisions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("the ADR stands beside ADR-0070 and names every Phase 34 decision", () => {
  const doc = adr();
  assert.match(prose(), /Stands beside \[ADR-0070\]\(0070-[a-z-]+\.md\), which is not changed\./u);
  for (const item of [
    "`messaging.personal`",
    "`messaging.manage`",
    "`OCW_MESSAGING_PERSONAL_MAX_LIVE`",
    "`createBotNetwork`",
    "`ocw_whatsapp_read`",
    "`ocw_whatsapp_draft`",
    "`whatsapp.send`",
    "`automation.create`",
    "`personal_whatsapp`",
    "`app.prune_messaging_key_receipts`",
    "ADR-0136",
    "ADR-0146",
  ])
    assert.ok(doc.includes(item), item);
  for (const rule of [
    /only chosen chats\*\* \(the default\)/u,
    /default 14, maximum 30/u,
    /1 to 30 days \(default 14\)/u,
    /every 5 to 15 minutes/u,
    /\(default 50\)/u,
  ])
    assert.match(prose(), rule);
});

test("the ADR never keeps the phone number or the QR", () => {
  assert.match(
    prose(),
    /phone number is used only for that one pairing request and is never stored, logged, audited/u,
  );
  assert.match(prose(), /QR is never stored or logged/u);
});

test("the ADR keeps sending off by default and never resends an unknown outcome", () => {
  assert.match(prose(), /Sending is off by default/u);
  assert.match(prose(), /never resent/u);
});

test("the contributor guide links personal WhatsApp in its existing messaging row", () => {
  const lines = readFileSync("AGENTS.md", "utf8").trimEnd().split("\n");
  assert.ok(lines.length < 200, `AGENTS.md has ${lines.length} lines`);
  const row = lines.find((line) => line.startsWith("| Messaging and mini apps |"));
  assert.ok(row);
  for (const item of ["`messaging.personal`", "`whatsapp.send`", `(docs/adr/${found[0]})`])
    assert.ok(row.includes(item), item);
  assert.deepEqual(
    lines.filter((line) => line.includes("messaging.personal")),
    [row],
  );
});

test("the operator guide documents personal WhatsApp and its running cap", () => {
  const doc = readFileSync("docs/MESSAGING.md", "utf8");
  const start = doc.indexOf("\n## Personal WhatsApp\n");
  assert.ok(start > doc.indexOf("\n## Connect and recover\n"), "after Connect and recover");
  const end = doc.indexOf("\n## ", start + 1);
  const section = doc.slice(start, end === -1 ? undefined : end).replace(/\s+/gu, " ");
  assert.ok(section.includes("`OCW_MESSAGING_PERSONAL_MAX_LIVE`"));
  assert.ok(section.includes(`adr/${found[0]}`));
  assert.match(section, /never collects or keeps phone numbers/u);
});

test("the status page records Phase 34 once, linked to its ADR", () => {
  const status = readFileSync("docs/STATUS.md", "utf8");
  const entries = status
    .split("\n- **")
    .filter((bullet) => bullet.startsWith("34 Personal WhatsApp for Alter"));
  assert.equal(entries.length, 1, "exactly one STATUS bullet for Phase 34");
  assert.ok(
    entries[0].startsWith(
      `34 Personal WhatsApp for Alter** ([ADR-${found[0].slice(0, 4)}](adr/${found[0]}))`,
    ),
  );
});
