import { describe, expect, it } from "vitest";
import { GROWTH_STEMS, growthCaptureName } from "./growth-screens";
import { growthActor, growthBarrier, localGrowthFake, reviewRoot, withGrowthBarrier } from "./memory-growth";

describe("isolated memory-growth journeys", () => {
  it("releases a parked real operation even if an assertion interrupts the capture", async () => {
    const gate = growthBarrier();
    let finished = false;
    const operation = gate.park().then(() => {
      finished = true;
    });
    await expect(
      withGrowthBarrier(gate, async () => {
        expect(finished).toBe(false);
        throw Error("stop before capture");
      }),
    ).rejects.toThrow("stop before capture");
    await operation;
    expect(finished).toBe(true);
    await gate.park();
  });
  it("has exactly 72 distinct private review paths", () => {
    const names = GROWTH_STEMS.flatMap((stem) =>
      [390, 1440].flatMap((width) => [false, true].map((dark) => growthCaptureName(stem, width, dark))),
    );
    expect(new Set(names).size).toBe(72);
    expect(names[0]).toBe("0729-capacity-390");
    expect(names.at(-1)).toBe("0729-reviewer-1440-dark");
    expect(() => growthCaptureName("history", 768, false)).toThrow();
    expect(() => growthCaptureName("../outside" as "history", 1440, false)).toThrow();
  });
  it("keeps actors and review contexts independent and only addresses a local fake", () => {
    const actors = ["owner", "reviewer", "outsider"].flatMap((role) =>
      ["patterns", "night"].map((scene) => growthActor(scene, role as "owner" | "reviewer" | "outsider")),
    );
    expect(new Set(actors.map((x) => x.email)).size).toBe(6);
    for (const actor of actors) expect(actor.email).toMatch(/@ocw\.test$/u);
    expect(reviewRoot("a/b")).toBe("/api/v1/me/agents/a%2Fb/memory-review");
    expect(localGrowthFake("http://127.0.0.1:5712")).toBe("http://127.0.0.1:5712");
    for (const url of [
      "",
      "http://localhost:5712",
      "http://127.0.0.1:5712/other",
      "http://127.0.0.1.test:80",
      "https://api.example.com",
    ])
      expect(() => localGrowthFake(url)).toThrow();
  });
});
