/**
 * A process boundary keeps the desktop package independent of the root test
 * stack. Read only a disposable identity from stdin. Return only stable IDs.
 */
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { AgentChannelAsk, AgentChannelAskResponse } from "../../packages/contracts/src/questions";
import { publishFor, startInspectionExample } from "./mini-apps";

async function seedDesktop() {
  const { email, password } = JSON.parse(readFileSync(0, "utf8"));
  if (
    typeof email !== "string" ||
    !/^inspection-[a-f0-9-]{36}@ocw\.test$/.test(email) ||
    typeof password !== "string" ||
    !/^E2e-only-[a-f0-9-]{36}$/.test(password)
  )
    throw new Error("Expected a disposable desktop identity.");
  const browser = await chromium.launch();
  try {
    const w = await startInspectionExample(browser, "desktop", "light", {
      email,
      password,
      name: "Sky Morgan",
    });
    try {
      const details = await publishFor(w, w.source);
      const { ask, cell, bot } = await w.agent();
      const turn = await ask("Ask which shift to book for my inspection.");
      const input = AgentChannelAsk.parse({
        eventId: turn.turn.eventId,
        agentId: bot.id,
        question: "Which inspection shift?",
        options: ["Early shift", "Late shift"],
      });
      const result = AgentChannelAskResponse.parse((await cell.request("POST", "/questions", input)).body);
      if (!result.ok) throw new Error("Question refused.");
      await turn.done();
      return { appId: details.summary.scope.appId, botId: bot.id, dmId: bot.dmId };
    } finally {
      await w.close();
    }
  } finally {
    await browser.close();
  }
}

seedDesktop().then(
  (result) => process.stdout.write(JSON.stringify(result)),
  () => {
    process.stderr.write("Desktop inspection setup failed.\n");
    process.exitCode = 1;
  },
);
