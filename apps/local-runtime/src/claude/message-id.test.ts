import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "vitest";
import { createFakeModelServer } from "../../../../infra/fake-model/server.mjs";
import { AsyncQueue } from "../async-queue";
import { makeOfflineDirs, offlineRecorderEnv } from "../fixtures/offline-env";
import { realClaudeCli } from "../testing-claude-cli";

/**
 * What the API relies on when it sends a turn again (`apps/api/src/modules/device/delivery-id.ts`), asked of the real
 * Claude Code with a fake model: it drops a message whose id it has had, and takes the same UUID written with other
 * letter case. If this goes red after an upgrade of the SDK or the CLI, a turn that is sent again hangs in silence:
 * change how a delivery writes its id before the new version ships.
 */
it("Claude Code compares message ids as text", { timeout: 60_000 }, async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ocw-message-id-")));
  let asked = "";
  const model = createFakeModelServer({ onRequest: (r) => (asked += JSON.stringify(r.body)) });
  await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
  // Refuses an endpoint that is not on this computer, and any credential but the fake one.
  const env = offlineRecorderEnv({
    env: process.env,
    tmp,
    fakeUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
  });
  makeOfflineDirs(env);
  const input = new AsyncQueue<SDKUserMessage>();
  const say = (uuid: string, content: string) =>
    input.push({
      type: "user",
      uuid: uuid as SDKUserMessage["uuid"],
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: "",
    });
  const running = query({
    prompt: input,
    options: { pathToClaudeCodeExecutable: realClaudeCli(), cwd: tmp, env, model: "fake-model" },
  });
  const giveUp = setTimeout(() => running.close(), 45_000);
  let answered = 0;
  try {
    const id = `a${randomUUID().slice(1)}`;
    say(id, "First.");
    for await (const message of running) {
      if (message.type !== "result") continue;
      expect(message).toMatchObject({ subtype: "success", is_error: false });
      answered += 1;
      if (answered === 1) {
        say(id, "The same id: dropped without a word.");
        say(id.toUpperCase(), "The same UUID in another writing.");
      } else if (answered === 2) say(randomUUID(), "Last.");
      else break;
    }
    // Two answers, then silence: it now takes both writings for one id. Four: it no longer drops a repeated id.
    expect(answered).toBe(3);
    expect(asked).toContain("The same UUID in another writing.");
    expect(asked).not.toContain("The same id: dropped without a word.");
  } finally {
    clearTimeout(giveUp);
    input.close();
    running.close();
    model.closeAllConnections();
    await new Promise((done) => model.close(done));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
