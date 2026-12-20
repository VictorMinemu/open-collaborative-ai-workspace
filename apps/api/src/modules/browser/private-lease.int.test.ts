import { expect, it } from "vitest";
import { eventually, heldFixture, privateStack } from "./private-testing";

const setup = privateStack();

it("fences a competing command, ordinary hand-back and all observers until a protected page is discarded", async () => {
  const l = setup(),
    { s } = l;
  const { ask, socket } = await heldFixture(l);
  try {
    const before = s.sandboxd.stats().calls;
    for (const name of ["snapshot", "screenshot", "wait", "act", "close"]) {
      const body = name === "act" ? { action: "click", ref: "r1" } : name === "wait" ? { ms: 50 } : {};
      const result = await l.browser(name, ask.ev, body);
      expect(result.status).toBeGreaterThanOrEqual(400);
    }
    const after = s.sandboxd.stats().calls;
    for (const op of [
      "contextSnapshot",
      "contextScreenshot",
      "contextAct",
      "contextWait",
      "contextInput",
    ] as const)
      expect(after[op]).toBe(before[op]);
    expect(
      s.stack.built.browser
        .live()
        ?.stats()
        .contexts.find((c) => c.contextId === ask.contextId)?.upstream,
    ).toBe(false);
    socket.send({ type: "release" });
    await eventually(
      async () =>
        !!(await s.su.query("select closed_at from app.browser_contexts where id=$1", [ask.contextId]))
          .rows[0]?.closed_at,
    );
    expect((await s.su.query("select id from app.browser_sessions")).rowCount).toBe(0);
  } finally {
    socket.close();
  }
});

it("closes on disconnect, Stop or deadline and cannot revive an operation", async () => {
  const l = setup(),
    { s } = l;
  for (const event of ["disconnect", "stop", "deadline"]) {
    const { ask, socket, generation } = await heldFixture(l);
    try {
      if (event === "disconnect") socket.close();
      else if (event === "stop")
        expect((await s.sam.request("POST", `/api/v1/agent-turns/${ask.ev.eventId}/stop`, {})).status).toBe(
          200,
        );
      else await s.stack.built.browser.sweeper.runOnce(Date.now() + 200000);
      await eventually(
        async () =>
          !!(
            await s.su.query("select closed_at from app.signin_private_holds where generation=$1", [
              generation,
            ])
          ).rows[0]?.closed_at,
      );
      expect(
        (await s.su.query("select closed_at from app.browser_contexts where id=$1", [ask.contextId])).rows[0]
          ?.closed_at,
      ).toBeTruthy();
      expect(
        (await s.su.query("select status from app.browser_signin_requests where id=$1", [ask.requestId]))
          .rows[0]?.status,
      ).toBe("stopped");
    } finally {
      socket.close();
    }
  }
});
