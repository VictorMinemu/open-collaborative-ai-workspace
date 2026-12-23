import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// The number floats to the next free one, so the ADR is found by its slug.
const SLUG = "-work-zone-connector-bridge.md";
const adrs = readdirSync("docs/adr").filter((name) => /^\d{4}-.+\.md$/u.test(name));
const found = adrs.filter((name) => name.endsWith(SLUG));

function adr() {
  assert.equal(found.length, 1, `exactly one docs/adr/NNNN${SLUG} must exist, found ${found.length}`);
  return readFileSync(`docs/adr/${found[0]}`, "utf8");
}

/** The text on one line, so a sentence is found wherever the ADR wraps it. */
const prose = () => adr().replace(/\s+/gu, " ");

test("one accepted ADR records the Work Zone connector bridge, under a number of its own", () => {
  const doc = adr();
  const number = found[0].slice(0, 4);
  assert.deepEqual(
    adrs.filter((name) => name.startsWith(`${number}-`)),
    found,
  );
  assert.ok(doc.startsWith(`# ADR-${number} · Work Zone connector bridge\n`), "title");
  assert.match(doc, /^\*\*Status\*\* Accepted$/mu);
  assert.match(doc, /^\*\*Date\*\* \d{4}-\d{2}-\d{2}$/mu);
  for (const heading of ["Context", "Decision", "Consequences"])
    assert.match(doc, new RegExp(`^## ${heading}$`, "mu"), heading);
});

test("the ADR names every decision the bridge adds to ADR-0115 section 3", () => {
  const doc = adr();
  for (const item of [
    "ADR-0115",
    "ADR-0067",
    "ADR-0071",
    "ADR-0026",
    "ADR-0038",
    "`ocw_connectors`",
    "`connectorBridge`",
    "`connector_generation`",
    "`work_connector.call`",
    "`work_connector_calls`",
    "`work_session.connector_call`",
    "`ocw_account`",
    "`account_choice_required`",
    "`plan_mode`",
    "`alwaysLoad`",
    "`connectors:connect`",
    "`connectors:manage`",
    "`ExternalMcpScope`",
    "`connector.call`",
    "`connector.card`",
    "`accountCovers`",
    "`work_zone`",
  ])
    assert.ok(doc.includes(item), item);
  for (const limit of [/\b100 calls\b/u, /\b256 tools\b/u, /\b660 (?:s|seconds)\b/u])
    assert.match(prose(), limit);
});

test("the ADR keeps credentials and addresses off the device, and the device off the network", () => {
  assert.match(prose(), /no token, URL or MCP server address (?:ever )?reaches the device/iu);
  assert.match(prose(), /the device never opens a listening port/iu);
});

test("the ADR keeps a public-list publisher's words away from the model", () => {
  assert.match(
    prose(),
    /public list[^.]*no upstream wording \(title, description or schema prose\) reaches a model/iu,
  );
});

test("the ADR keeps a session's connect request apart from the person's chats", () => {
  assert.match(prose(), /belongs to that session/iu);
  assert.match(prose(), /never supersedes a chat request/iu);
});

test("the contributor guide and the 07.42 status entry link to the connector bridge decision", () => {
  const lines = readFileSync("AGENTS.md", "utf8").trimEnd().split("\n");
  assert.ok(lines.length < 200);
  const row = lines.find((line) => line.startsWith("| Connectors, keychain, templates |"));
  assert.ok(row);
  for (const item of ["`ocw_connectors`", "`work_connector.call`", `(docs/adr/${found[0]})`])
    assert.ok(row.includes(item), item);
  const status = readFileSync("docs/STATUS.md", "utf8");
  const entry = status.split("\n- **").find((bullet) => bullet.startsWith("07.42 "));
  assert.ok(entry?.includes(`[ADR-${found[0].slice(0, 4)}](adr/${found[0]})`));
});
