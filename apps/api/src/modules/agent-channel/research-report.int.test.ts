import { expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { quote, report, useResearch } from "../../testing-research";

const f = useResearch({ storage: true });
it("delivers the same Markdown and file with restricted metadata, counts cited sources once and rejects forged citations", async () => {
  const t = await f.start();
  const e = await t.next(await t.collect());
  const invalid = await t.call(e, "research/finish", {
    report: report.replace("## Contradictions", "## Sources"),
  });
  expect(invalid.body).toMatchObject({ ok: false });
  const finished = await t.call(e, "research/finish", { report });
  expect(finished.body, JSON.stringify(finished)).toMatchObject({ ok: true });
  const run = await t.run();
  const msg = (await t.messages()).find((m) => m.id === run.report_message_id);
  expect(msg?.research).toMatchObject({
    depth: "standard",
    partial: null,
    removedLinks: 1,
    counts: { verified: 1, unresolved: 1 },
    sources: [{ n: 1, url: f.page() }],
  });
  expect(msg?.body).toContain(quote);
  expect(msg?.body).toContain("(unverified quote)");
  expect(msg?.body).not.toMatch(/wrong\.example|\[S1\]/u);
  expect(msg?.body).toMatch(
    /## Summary[\s\S]*## Findings[\s\S]*## Contradictions[\s\S]*## Unresolved[\s\S]*## Sources/u,
  );
  expect(msg?.attachments).toHaveLength(1);
  expect(msg?.attachments[0].id).toBe(run.report_attachment_id);
  expect(JSON.stringify(msg?.attachments)).toContain("research-who-checks-the-release.md");
  const download = (who: TestClient) =>
    fetch(t.s.stack.baseUrl + msg?.attachments[0].downloadUrl, {
      headers: { cookie: who.cookieHeader, origin: WEB_ORIGIN },
      redirect: "manual",
    });
  const res = await download(t.s.sam);
  expect(res.status).toBe(302);
  expect(await (await fetch(res.headers.get("location")!)).text()).toBe(msg?.body);
  for (const peer of [t.s.alex, t.s.eve]) {
    expect([403, 404]).toContain((await download(peer)).status);
    const history = await peer.request("GET", `/api/v1/conversations/${t.conversationId}/messages`);
    expect([403, 404]).toContain(history.status);
    expect(JSON.stringify(history.body)).not.toContain(quote);
  }
  const sources = await t.s.su.query(
    "select n,cited from app.web_sources where scope_kind='task' and scope_key=$1",
    [t.id],
  );
  expect(sources.rows).toEqual([{ n: 1, cited: true }]);
  expect((await t.card()).research.reportMessageId).toBe(msg?.id);
  const rows = (
    await t.s.su.query(
      "select action,metadata from app.audit_events where action like 'research.%' and resource_id=$1 order by occurred_at",
      [t.id],
    )
  ).rows;
  expect(rows.map((r) => r.action)).toEqual(["research.start", "research.finish"]);
  expect(JSON.stringify(rows)).not.toMatch(/checklist|checks the release|doc\.md|wrong\.example/iu);
}, 60_000);
it("publishes a checked source and a dated archive with the same timestamp in the report and Markdown file", async () => {
  const t = await f.start();
  const reading = await t.collect();
  const archive = new URL("blocked-403", f.page()).href;
  const read = await t.call(reading, "web/read", { targets: [archive] });
  expect(read.body).toMatchObject({
    pages: [{ sourceId: "S2", outcome: "archived", archivedAt: "2024-01-02T12:00:00.000Z" }],
  });
  const writing = await t.next(reading);
  const finish = await t.call(writing, "research/finish", {
    report: report.replace(
      "## Contradictions",
      "- Supported: An archived record is available. [S2]\n\n## Contradictions",
    ),
  });
  expect(finish.body).toMatchObject({ ok: true });
  const run = await t.run();
  const msg = (await t.messages()).find((m) => m.id === run.report_message_id);
  expect(msg?.research.sources).toMatchObject([
    { n: 1, url: f.page() },
    { n: 2, url: archive, archivedAt: "2024-01-02T12:00:00.000Z" },
  ]);
  expect(msg?.body).toContain("archived 2024-01-02");
  const link = await fetch(t.s.stack.baseUrl + msg?.attachments[0].downloadUrl, {
    headers: { cookie: t.s.sam.cookieHeader, origin: WEB_ORIGIN },
    redirect: "manual",
  });
  expect(link.status).toBe(302);
  expect(await (await fetch(link.headers.get("location")!)).text()).toBe(msg?.body);
}, 60_000);
