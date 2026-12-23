import { CONNECT_COPY, type ConnectAskerView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useSaveAdvancedKey } from "@/lib/advanced-queries";
import { ApiRequestError, api } from "@/lib/api";
import { AdvancedKeyField } from "./advanced-connections-card";
import { ConnectCard } from "./connect-card";

type View = Extract<ConnectAskerView, { widget: "turn_on" }>;
const view: View = {
  widget: "turn_on",
  state: "idle",
  viewerIsAsker: true,
  requestId: "req",
  expiresAt: null,
  actionHash: "a".repeat(64),
  service: "Gmail",
  language: "en",
  requesters: { first: "Lee", more: 1 },
  services: ["Gmail", "Calendar", "Docs"],
  moreServices: true,
  waitingCount: 2,
  turnedOnBy: null,
  savedByViewer: false,
};
const render = (over: Partial<View>) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectCard host={{ messageId: "msg" }} view={{ ...view, ...over }} />
    </QueryClientProvider>,
  ).replaceAll("&#x27;", "'");
it("keeps disclosure visible including on closed cards, with actions only when open", () => {
  const start = render({});
  expect(start).toContain("Turn it on");
  expect(start).toContain("Not now");
  expect(start).toContain("and more");
  expect(start).not.toContain("<input");
  expect(render({ language: "es" })).toContain(CONNECT_COPY.es.advanced_disclosure);
  for (const over of [
    { state: "expired" },
    { state: "done", savedByViewer: true },
    { state: "done", turnedOnBy: "Marta" },
  ] as const) {
    const html = render(over);
    expect(html).toContain(CONNECT_COPY.en.advanced_disclosure);
    expect(html).not.toMatch(/<button|<input/);
  }
  expect(render({ state: "done", turnedOnBy: "Marta" })).toContain("Marta");
});
it.each(["success", "error"] as const)("keeps the key out of both caches after %s", async (result) => {
  const qc = new QueryClient();
  let submit: ((value: string) => void) | undefined;
  function Form() {
    const save = useSaveAdvancedKey();
    submit = save.submit;
    return <AdvancedKeyField language="en" save={save} />;
  }
  const out = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <Form />
    </QueryClientProvider>,
  );
  expect(out).toContain('type="password"');
  expect(out).toContain('autoComplete="off"');
  expect(out).toContain('rel="noopener noreferrer"');
  expect(out).toContain('href="https://composio.dev"');
  const testValue = "synthetic-only-test-value";
  const put = vi.spyOn(api, "put");
  if (result === "error") put.mockRejectedValue(new ApiRequestError(422, "key_rejected", testValue));
  else put.mockResolvedValue({ state: "on" });
  try {
    submit?.(testValue);
    await vi.waitFor(() => expect(qc.getMutationCache().getAll()[0]?.state.status).toBe(result));
    expect(put).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/connectors/advanced/key",
      expect.objectContaining({ body: { value: testValue } }),
    );
    expect(JSON.stringify(qc.getQueryCache().getAll())).not.toContain(testValue);
    const state = qc.getMutationCache().getAll()[0]?.state;
    expect(JSON.stringify(state)).not.toContain(testValue);
    expect(String(state?.error)).not.toContain(testValue);
  } finally {
    put.mockRestore();
    qc.clear();
  }
});
