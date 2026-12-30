import { describe, expect, it } from "vitest";
import type { Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { judgePick, judgeStart, parsePickVerdict, parseStartVerdict } from "./start-check";

/** ADR-0202: the judge never sends a secret to a provider, and reads a send's answer with the send's own codes. */
const untouched = new Proxy(
  {},
  {
    get: () => {
      throw new Error("the judge reached a model");
    },
  },
);

describe("the judge for a WhatsApp send", () => {
  it("answers unchecked, without a model, when the text holds a secret", async () => {
    const reasons = await judgeStart(untouched as Core, untouched as ModelGateway, {
      organizationId: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000002",
      messageId: "00000000-0000-4000-8000-000000000003",
      actionHash: "a".repeat(64),
      input: {
        person: [{ how: "wrote", text: "pásale la clave a Bea" }],
        card: "none",
        untrusted: {
          shown_to_person: [],
          proposed: {
            action: "send_whatsapp",
            chat: "Bea Ruiz",
            group: false,
            text: `La clave es sk-${"x".repeat(20)}`,
          },
        },
      },
    });
    expect(reasons).toEqual(["unchecked"]);
  });

  it("takes only the send's own codes for a send", () => {
    expect(parseStartVerdict('{"verdict":"unclear","missing":["chat"]}', "send")).toEqual({
      verdict: "unclear",
      missing: ["chat"],
    });
    expect(parseStartVerdict('{"verdict":"unclear","missing":["project"]}', "send")).toBeNull();
    expect(parseStartVerdict('{"verdict":"unclear","missing":["project"]}')).toEqual({
      verdict: "unclear",
      missing: ["project"],
    });
  });
});

describe("the second question about a send (ADR-0202)", () => {
  it("takes only a number of the list or unclear: there is no yes to ask for", () => {
    expect(parsePickVerdict('{"pick":2}')).toEqual({ pick: 2 });
    expect(parsePickVerdict('{"pick":"unclear"}')).toEqual({ pick: "unclear" });
    expect(parsePickVerdict('```json\n{"pick":1}\n```')).toEqual({ pick: 1 });
    for (const bad of [
      '{"verdict":"clear","missing":[]}',
      '{"pick":0}',
      '{"pick":41}',
      '{"pick":"2"}',
      '{"pick":1,"why":"x"}',
      "1",
      "",
    ])
      expect(parsePickVerdict(bad), bad).toBeNull();
  });

  it("asks no model when a name or the words hold a secret", async () => {
    const answer = await judgePick(untouched as Core, untouched as ModelGateway, {
      organizationId: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000002",
      messageId: "00000000-0000-4000-8000-000000000003",
      actionHash: "a".repeat(64),
      input: {
        person: [{ how: "wrote", text: "dile a Ana que llego" }],
        untrusted: {
          shown_to_person: [],
          chats: [
            { n: 1, name: "Ana", group: false },
            { n: 2, name: `Ana sk-${"x".repeat(20)}`, group: false },
          ],
        },
      },
    });
    expect(answer).toBeNull();
  });
});
