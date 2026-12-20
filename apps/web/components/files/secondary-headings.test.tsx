import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CardBody } from "./card-body";
import { FilesChanged } from "./files-changed";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
const agentId = "01a11635-d6e7-7c87-9f17-0000000000f1";
const id = "01a11635-d6e7-7c87-9f17-0000000000f2";
function outline(client: QueryClient, children: React.ReactNode) {
  const html = renderToStaticMarkup(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
  return [...html.matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
}
it("keeps the file card title one level below Files in either representation", () => {
  const client = new QueryClient();
  const title = "Office directory";
  const target = { root: "connector" as const, id, agentId };
  const base = ["files", "cards", agentId, "connector"];
  client.setQueryData([...base, "card", id], {
    kind: "connector",
    id,
    title,
    status: "Connected",
    accounts: [],
    tools: 2,
    asks: 1,
  });
  client.setQueryData([...base, "text", id], {
    text: "kind: connector\ntitle: Office directory\n\n# Office directory\n\n- **Tools** — 2\n",
  });
  for (const text of [false, true]) {
    expect(
      outline(
        client,
        <CardBody target={target} file={null} text={text} close={vi.fn()} back={false} focus={false} />,
      ),
    ).toEqual([2]);
  }
});
it("does not rely on other messages to supply headings above the changes panel", () => {
  const client = new QueryClient();
  const turn = { agentId, eventId: id, name: "Planner" };
  expect(outline(client, <FilesChanged turn={turn} count={2} />)).toEqual([2]);
});
