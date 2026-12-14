import { WEB_QUESTION_KINDS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ES_50, runSpanishCheck } from "./eval";

it("validates fifty distinct questions, all kinds, and expected domains", () => {
  expect(ES_50).toHaveLength(50);
  expect(new Set(ES_50.map((q) => q.question))).toHaveLength(50);
  expect(new Set(ES_50.map((q) => q.kind))).toEqual(new Set(WEB_QUESTION_KINDS));
  for (const item of ES_50)
    for (const domain of item.domains) expect(domain).toMatch(/^[a-z0-9.-]+\.[a-z]+$/u);
});
it("limits concurrency to two and credits only a whole domain or a subdomain in the top five", async () => {
  let inFlight = 0,
    max = 0;
  const progress: number[] = [];
  const result = await runSpanishCheck(
    async (item, i) => {
      max = Math.max(max, ++inFlight);
      await new Promise<void>((resolve) => setImmediate(resolve));
      inFlight--;
      const domain = item.domains[0];
      const miss = { host: `bad${domain}`, provider: "duckduckgo" as const };
      const hit = { host: `www.${domain}`, provider: "wikipedia" as const };
      return {
        providers: [
          { provider: "duckduckgo", outcome: "answered" },
          { provider: "wikipedia", outcome: "answered" },
        ],
        results: i % 2 ? [miss, hit] : [miss, miss, miss, miss, miss, hit],
      };
    },
    async (n) => {
      progress.push(n);
    },
  );
  expect(max).toBe(2);
  expect(progress).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(result).toMatchObject({
    score: 25,
    unsearchable: 0,
    byProvider: { wikipedia: { questions: 50, good: 25 }, duckduckgo: { questions: 50, good: 0 } },
  });
});
