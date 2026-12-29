import { createFakeComposio, type FakeComposioHandler } from "../../../infra/fake-model/fake-composio.mjs";
import { authorize, type ConnectorsStack, callback, startConnectorsStack } from "./testing-connectors";

export { FAKE_COMPOSIO_KEY } from "../../../infra/fake-model/fake-composio.mjs";

import { CONNECT_CELL_TOKEN } from "./testing-connect";
export const ADVANCED_CELL_TOKEN = CONNECT_CELL_TOKEN;
export type AdvancedStack = ConnectorsStack & { fakeComposio: FakeComposioHandler };
export async function startAdvancedStack(
  opts: { env?: Record<string, string>; logLevel?: string } = {},
): Promise<AdvancedStack> {
  let fakeComposio!: FakeComposioHandler;
  const s = await startConnectorsStack({
    ...opts,
    mount(publicBase) {
      fakeComposio = createFakeComposio({ publicBase });
      return {
        handle: fakeComposio,
        env: { OCW_COMPOSIO_BASE_URL: `${publicBase}/composio`, OCW_CELL_TOKEN: ADVANCED_CELL_TOKEN },
      };
    },
  });
  return { ...s, fakeComposio };
}
export const saveComposioKey = (s: ConnectorsStack, value: string, client = s.victor) =>
  client.request("PUT", "/api/v1/connectors/advanced/key", { value });
export async function completeHostedSignIn(
  s: ConnectorsStack,
  authorizeUrl: string,
  client = s.sam,
  decision: "allow" | "deny" = "allow",
  /** The address the person picks on the provider's page (OCW is never told). */
  mailbox?: string,
) {
  const url = new URL(authorizeUrl);
  url.searchParams.set("decision", decision);
  if (mailbox) url.searchParams.set("mailbox", mailbox);
  return callback(s, await authorize(s, url.href), client);
}
export { createAdvancedJobs, ensureAdvancedRequest } from "./modules/connectors";
