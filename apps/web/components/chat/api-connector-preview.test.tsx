import { ConnectApiPreview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiConnectorPreview } from "./api-connector-preview";

const action = { title: "List orders", changesData: false, method: "GET", path: "/items" };
const render = (extras: object = {}, language: "en" | "es" = "en") => {
  const api = ConnectApiPreview.parse({
    service: "Shop",
    host: "items.example.org",
    auth: "header_key",
    actions: [action, { title: "Create order", changesData: true, method: "POST", path: "/orders" }],
    outsideContent: true,
    sourceHost: "docs.example.org",
    warnings: [],
    ...extras,
  });
  return renderToStaticMarkup(<ApiConnectorPreview api={api} language={language} />);
};
const words = (html: string) => html.replace(/<[^>]+>/gu, "");
describe("declarative actions preview", () => {
  it("states the destination, changes and source before the person commits", () => {
    const out = render();
    expect(out).toMatch(/<span[^>]*font-mono[^>]*break-all[^>]*>items.example.org/);
    const copy = words(out);
    for (const line of [
      "Your key is sent only to items.example.org.",
      "It can do 2 things. 1 changes data.",
      "List orders",
      "Create order",
      "Changes data",
      "Details",
      "Anything that changes data asks you first.",
      "Drafted from the documentation at docs.example.org. Check the actions before you connect.",
    ])
      expect(copy).toContain(line);
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain("min-h-11 lg:min-h-8");
    expect(out).not.toContain("/orders");
  });
  it("shows five actions initially and displays untrusted titles as literal text", () => {
    const titles = [
      "<img src=x onerror=alert(1)>",
      "[link](https://evil.example)",
      "three",
      "four",
      "five",
      "six",
    ];
    const out = render({ actions: titles.map((title) => ({ ...action, title })) });
    expect(out).not.toMatch(/<(?:img|a)\b/u);
    expect(out).toContain("&lt;img");
    expect(out).toContain(titles[1]);
    expect(words(out)).toContain("Show all 6");
    expect(words(out)).not.toContain("six");
    expect(words(out)).not.toContain("Anything that changes data");
  });
  it("shows warnings once, in Spanish, with company sign-in copy", () => {
    const out = words(
      render(
        {
          auth: "company_sign_in",
          warnings: ["invisible_unicode", "invisible_unicode", "get_looks_like_write"],
        },
        "es",
      ),
    );
    expect(out).toContain("Al iniciar sesión das acceso a items.example.org.");
    expect(out).toContain("Cambia datos");
    expect(out).toContain("Todo lo que cambie datos te preguntará antes.");
    expect(out.match(/invisibles/g)).toHaveLength(1);
    expect(out).toContain("acciones de lectura");
  });
});
