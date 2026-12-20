import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { privateProbe } from "./server.mjs";

test("synthetic private outputs and reflected failures have different in-memory controls", () => {
  const marker = randomUUID();
  assert.equal(privateProbe("normal"), null);
  assert.equal(privateProbe("[[private:bad]]"), null);
  const input = "[[private:" + marker + "]]";
  const result = privateProbe(input);
  assert.equal(result.reply.startsWith("response-"), true);
  assert.equal(result.reply.includes(marker), false);
  assert.equal(result.reply === privateProbe(input).reply, true);
  assert.equal(privateProbe(input + " [[http:500]]").failure.includes(marker), true);
});
