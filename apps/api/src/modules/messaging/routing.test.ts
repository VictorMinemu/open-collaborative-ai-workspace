import { expect, it } from "vitest";
import { selectRoute } from "./routing";

const data = [
  { kind: "default", match: "", profileId: "d", id: "4", priority: 4 },
  { kind: "keyword", match: "ticket", profileId: "k", id: "3", priority: 3 },
  { kind: "menu", match: "2", profileId: "m", id: "5", priority: 5 },
  { kind: "owner", match: "peer", profileId: "o", id: "2", priority: 2 },
  { kind: "pin", match: "peer", profileId: "p", id: "1", priority: 1 },
] as const;
it("uses whole text NFKC, explicit priority and stable IDs, never fuzzy classification", () => {
  expect(selectRoute(data, "peer", "Ticket")?.profileId).toBe("p");
  expect(selectRoute(data.slice(0, -1), "peer", "ticket")?.profileId).toBe("o");
  expect(selectRoute(data, "other", " ＴＩＣＫＥＴ ")?.profileId).toBe("k");
  expect(selectRoute(data, "other", "2")?.profileId).toBe("m");
  expect(selectRoute(data, "other", "2. Ticket")?.profileId).toBe("d");
  expect(selectRoute([], "peer", "Ticket")).toBeNull();
});
