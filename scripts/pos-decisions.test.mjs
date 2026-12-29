import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// The number may float to the next free one, so the ADR is found by its slug.
const SLUG = "-onboarding-stage-and-guided-tour.md";
const adrs = readdirSync("docs/adr").filter((name) => /^\d{4}-.+\.md$/u.test(name));
const found = adrs.filter((name) => name.endsWith(SLUG));

function adr() {
  assert.equal(found.length, 1, `exactly one docs/adr/NNNN${SLUG} must exist, found ${found.length}`);
  return readFileSync(`docs/adr/${found[0]}`, "utf8");
}

/** The text on one line, so a sentence is found wherever the ADR wraps it. */
const flat = (text) => text.replace(/\s+/gu, " ");

/** The body of one `## heading` section, up to the next `## `. */
function section(doc, heading) {
  const start = doc.indexOf(`\n## ${heading}\n`);
  assert.ok(start !== -1, `section ${heading}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

const numbered = (text) => [...text.matchAll(/^(\d{1,2})\. \*\*/gmu)].map((m) => Number(m[1]));
const statusLine = (doc) => doc.split("\n\n").find((block) => block.startsWith("**Status**")) ?? "";

test("one accepted ADR records the onboarding stage and the guided tour, under a number of its own", () => {
  const doc = adr();
  const number = found[0].slice(0, 4);
  assert.deepEqual(
    adrs.filter((name) => name.startsWith(`${number}-`)),
    found,
  );
  assert.ok(doc.startsWith(`# ADR-${number} · Onboarding stage and guided tour`), "title");
  assert.match(doc, /^\*\*Status\*\* Accepted\./mu);
  assert.match(doc, /^\*\*Date\*\* \d{4}-\d{2}-\d{2}$/mu);
  for (const heading of [
    "Context",
    "Decision",
    "Corrections to ADR-0145 (personal WhatsApp)",
    "Consequences",
  ])
    assert.match(doc, new RegExp(`^## ${heading.replace(/[()]/gu, "\\$&")}$`, "mu"), heading);
  assert.deepEqual(
    numbered(section(doc, "Decision")),
    Array.from({ length: 15 }, (_, i) => i + 1),
  );
});

test("the Status line supersedes the owner's skip and leaves the accepted ADRs unchanged", () => {
  const status = flat(statusLine(adr()));
  assert.match(status, /Supersedes/u);
  assert.match(status, /skip/u);
  assert.match(status, /Amends \[ADR-0146\]\(0146-proactive-onboarding\.md\)/u);
  assert.match(status, /ADR-0062, ADR-0145 and ADR-0146 are not changed\./u);
});

test("the ADR names every Phase 35 mechanism by its real name", () => {
  const doc = adr();
  for (const item of [
    "`/agent/<botId>/welcome`",
    "`useDirectChatLive`",
    "`useDirectChatSend`",
    "`visibleNavItems`",
    "`PUT /api/v1/me/tour`",
    "`person_preferences`",
    "`interview_required`",
    "`onboarding.skip_refused`",
    "`dictation.available`",
    "`voiceLead`",
    "`endInterview`",
    "`expireInterview`",
    "`endInterviewForTest`",
    "`onboardingLocaleFor`",
    "`/chat`",
    "ADR-0052",
    "ADR-0062",
    "ADR-0146",
  ])
    assert.ok(doc.includes(item), item);
});

test("the ADR refuses only the first interview's skip and keeps every other end", () => {
  const doc = adr();
  const text = flat(doc);
  assert.match(text, /409 `interview_required`/u);
  assert.match(text, /only before any confirmed `PROFILE\.md` exists/u);
  assert.match(text, /A `\/perfil` re-run after a confirmed profile can still be ended by its owner/u);
  assert.match(text, /Non-owners still get the one 404/u);
  assert.match(text, /decline stays/u);
  for (const line of doc.split("\n")) assert.doesNotMatch(line, /owner (can|may) skip/iu, line);
});

test("the ADR records the six coordinator corrections to personal WhatsApp", () => {
  const corrections = section(adr(), "Corrections to ADR-0145 (personal WhatsApp)");
  assert.deepEqual(numbered(corrections), [1, 2, 3, 4, 5, 6]);
  const text = flat(corrections);
  for (const item of ["`pushName`", "`watch`", "`source`", "`sameAction`", "`hashInput`", "Disconnect"])
    assert.ok(text.includes(item), item);
  assert.match(text, /ADR-0145 is not changed/u);
});

test("the contributor guide carries the rule in its existing rows, within the line budget", () => {
  const lines = readFileSync("AGENTS.md", "utf8").trimEnd().split("\n");
  assert.ok(lines.length < 200, `AGENTS.md has ${lines.length} lines`);
  const link = `(docs/adr/${found[0]})`;
  const agent = lines.find((line) => line.startsWith("| Agent section and agent chats |"));
  assert.ok(agent);
  for (const item of ["`/agent/<botId>/welcome`", "`interview_required`", "`PUT /me/tour`", link])
    assert.ok(agent.includes(item), item);
  const messaging = lines.find((line) => line.startsWith("| Messaging and mini apps |"));
  assert.ok(messaging);
  for (const item of ["`pushName`", "`sameAction`", link]) assert.ok(messaging.includes(item), item);
  assert.deepEqual(
    lines.filter((line) => line.includes("onboarding-stage-and-guided-tour")),
    [agent, messaging],
  );
});
