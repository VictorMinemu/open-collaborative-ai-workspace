import { afterAll, beforeAll } from "vitest";
import { type FakeWeb, startFakeWeb, webTestOrigins } from "./modules/web-research/testing";

/** Give each suite its own local public site. The cell uses the same routes and egress checks as in production. */
export function useTestWeb() {
  let fake: FakeWeb;
  beforeAll(async () => {
    fake = await startFakeWeb();
  });
  afterAll(async () => {
    await fake?.close();
  });
  return { env: () => webTestOrigins(fake), page: () => fake.page("doc.md") };
}
