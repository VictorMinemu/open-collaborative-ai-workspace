import { describe, expect, it } from "vitest";
import type { Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { judgeStart, parseStartVerdict } from "./start-check";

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
