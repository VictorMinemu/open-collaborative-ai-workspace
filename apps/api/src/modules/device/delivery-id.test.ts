import { PromptPayload } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { canonicalPromptIds, deliveryId, withDeliveryIds } from "./delivery-id";

const id = "01a2c8e1-0538-754d-a6e7-07a8c17f12e4";
const other = "7be9f7ff-d3f6-48b5-9ca4-9b48ff48a0f1";

describe("the id of a prompt that is sent again", () => {
  it("is another text and the same UUID every time, the first being the platform's own", () => {
    const sent = Array.from({ length: 512 }, (_, n) => deliveryId(id, n));
    expect(sent[0]).toBe(id);
    expect(new Set(sent).size).toBe(512);
    expect(new Set(sent.map((x) => x!.toLowerCase()))).toEqual(new Set([id]));
  });

  it("is never one it had before: with every writing used there is none", () => {
    const three = "00000000-0000-4000-8000-00000000abca";
    const sent = Array.from({ length: 16 }, (_, n) => deliveryId(three, n));
    expect(new Set(sent).size).toBe(16);
    expect([16, 17, 1000].map((n) => deliveryId(three, n))).toEqual([null, null, null]);
    const none = "00000000-0000-4000-8000-000000000000";
    expect([0, 1].map((n) => deliveryId(none, n))).toEqual([none, null]);
  });

  it("goes to the device in place of the id, in the turn's own target too, without the private fields", () => {
    const again = deliveryId(id, 1)!;
    const wire = withDeliveryIds({
      promptId: id,
      text: "go on",
      deliveryId: again,
      controlTarget: { promptId: id, attemptId: other },
    });
    expect(wire).toEqual({
      promptId: again,
      text: "go on",
      controlTarget: { promptId: again, attemptId: other },
    });
    expect(PromptPayload.safeParse(wire).success).toBe(true);
  });

  it("names the running turn of a steer and of a stop as that turn was sent", () => {
    const into = deliveryId(other, 2)!;
    const controlTarget = { promptId: other, attemptId: id };
    const target = { promptId: into, attemptId: id };
    expect(withDeliveryIds({ promptId: id, controlTarget, targetDeliveryId: into })).toEqual({
      promptId: id,
      controlTarget: target,
    });
    expect(withDeliveryIds({ controlTarget, targetDeliveryId: into })).toEqual({ controlTarget: target });
    // Sent once, both of them: nothing changes.
    expect(withDeliveryIds({ promptId: id, controlTarget })).toEqual({ promptId: id, controlTarget });
  });

  it("is read back in every place where a device names a prompt, and nowhere else", () => {
    const again = deliveryId(id, 5)!;
    const frame = {
      type: "event",
      promptId: again,
      event: { type: "prompt.steered", promptId: again, intoPromptId: deliveryId(other, 3), text: again },
      receipt: { promptId: again },
      call: { arguments: { promptId: again } },
    };
    expect(canonicalPromptIds(frame)).toEqual({ promptId: id, asDelivered: again });
    expect(frame).toEqual({
      type: "event",
      promptId: id,
      event: { type: "prompt.steered", promptId: id, intoPromptId: other, text: again },
      receipt: { promptId: id },
      call: { arguments: { promptId: again } },
    });
    for (const odd of [null, "x", 1, [], { promptId: null }, { promptId: "Local-A" }]) {
      const copy = structuredClone(odd);
      expect(canonicalPromptIds(odd)).toBeNull();
      expect(odd).toEqual(copy);
    }
  });
});
