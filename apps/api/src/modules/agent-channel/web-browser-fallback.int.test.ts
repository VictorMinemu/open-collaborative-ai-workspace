import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { type FakeWeb, startFakeWeb, webTestOrigins } from "../web-research/testing";

let s: SandboxStack, fake: FakeWeb;
beforeAll(async () => {
  fake = await startFakeWeb();
  s = await startSandboxStack({ env: webTestOrigins(fake) });
  await s.setPolicy({ enabled: true });
  await s.su.query(
    'update app.agents set capabilities=capabilities || \'{"browser":true,"internet":true}\'::jsonb where id=$1',
    [s.scoutId],
  );
});
afterAll(async () => {
  await s?.stop();
  await fake?.close();
});
async function read(eventId: string) {
  return ok(s.cell("/web/read", { agentId: s.scoutId, eventId, targets: [fake.page("js-only.html")] }));
}
it("only uses a fresh, unsigned browser context and applies the snapshot redaction pass", async () => {
  const ev = await s.turnOf(s.sam, s.samDm);
  expect(ev.turn.tools).toContain("ocw_browser_open");
  const control = await fetch(`${s.sandboxd.url}/__control/browser/leak`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.sandboxd.token}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(control.ok).toBe(true);
  const answer = await read(ev.eventId);
  expect(answer.pages[0].outcome).toBe("read");
  expect(answer.block).toContain("[redacted]");
  expect(answer.block).not.toMatch(/OCW-SENTINEL|<script|document.getElementById/u);
  const stats = s.sandboxd.stats();
  expect(stats.calls).toMatchObject({
    contextOpen: 1,
    contextNavigate: 1,
    contextSnapshot: 1,
    contextClose: 1,
  });
  expect(stats.browser.contexts).toHaveLength(0);
  expect(
    (
      await s.su.query("select sandbox_calls,member_data from app.agent_turns where event_id=$1", [
        ev.eventId,
      ])
    ).rows[0],
  ).toEqual({ sandbox_calls: 2, member_data: false });
});
it("rechecks browser authority and the sandbox budget before opening a page", async () => {
  const ev = await s.turnOf(s.sam, s.samDm);
  const before = s.sandboxd.stats().calls.contextOpen;
  await s.setPolicy({ enabled: false });
  try {
    expect((await read(ev.eventId)).pages[0].outcome).toBe("needs_browser");
  } finally {
    await s.setPolicy({ enabled: true });
  }
  await s.su.query("update app.agent_turns set sandbox_calls=39 where event_id=$1", [ev.eventId]);
  expect((await read(ev.eventId)).pages[0].outcome).toBe("needs_browser");
  expect(s.sandboxd.stats().calls.contextOpen).toBe(before);
});
