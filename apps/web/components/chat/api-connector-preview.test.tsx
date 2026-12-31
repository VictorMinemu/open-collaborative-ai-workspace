import { ConnectApiPreview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiConnectorConfirm, ApiConnectorPreview } from "./api-connector-preview";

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
      "Reads data: 1",
      "Changes data: 1",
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
  it("never passes a part of the service for the whole", () => {
    expect(words(render({ total: 166 }))).toContain(
      "It covers 2 of the 166 actions in the service's documentation.".replace("'", "&#x27;"),
    );
    expect(words(render({ total: 2 }))).not.toContain("It covers");
    expect(words(render({ total: 166 }, "es"))).toContain("Cubre 2 de las 166 acciones");
  });
  it("says which read tries the key", () => {
    const out = words(render({ keyCheck: { title: "Show profile", path: "/v1/me" } }));
    expect(out).toContain("To check your key, this is read once before saving: Show profile");
    expect(out).toContain("GET /v1/me");
    expect(words(render())).not.toContain("To check your key");
    const sent = { title: "Show profile", path: "/v1/me?do=x", headers: ["X-Version: 2"] };
    expect(words(render({ keyCheck: sent }))).toContain("GET /v1/me?do=x · X-Version: 2");
  });
  it("names and has confirmed every address a credential goes to", () => {
    const api = { host: "items.example.org", basePath: "/a/7", signInAt: ["login.example.net/token"] };
    expect(words(render({ auth: "company_sign_in", ...api }))).toContain(
      "The sign-in itself goes to login.example.net/token.",
    );
    const confirm = (hosts: { host: string; basePath?: string; signInAt?: string[] }) =>
      words(
        renderToStaticMarkup(
          <ApiConnectorConfirm
            api={hosts}
            language="en"
            checked={false}
            disabled={false}
            onChange={() => {}}
          />,
        ),
      );
    expect(confirm(api)).toBe(
      "I checked: items.example.org/a/7, login.example.net/token are the right addresses, and this is who it is for.",
    );
    expect(confirm({ host: api.host })).toContain("items.example.org is the right address");
  });
  it("starts an update with what changes and what is new, marked, and says how many actions there will be", () => {
    const old = Array.from({ length: 6 }, (_, i) => ({ ...action, title: `Old ${i}`, path: `/old/${i}` }));
    const actions = [
      ...old,
      { ...action, title: "Edited", path: "/edited", change: "changed" },
      { ...action, title: "Fresh", path: "/fresh", method: "DELETE", changesData: true, change: "added" },
    ];
    const changes = { added: ["fresh"], removed: ["gone"], changed: ["edited"] };
    const out = words(render({ actions, changes }));
    expect(out).toContain("With this update the connection has 8 actions:");
    expect(out).toMatch(/Edited\s*Changed.*Fresh\s*New\s*Changes data.*Old 0.*Old 2/u);
    expect(out).not.toContain("Old 3");
    expect(out).toContain("Removed gone");
    // What is new is marked in the list. What stops being as it was is always named, however long the list is.
    expect(out).not.toContain("Added fresh");
    expect(out).toContain("Changed edited");
    const many = Array.from({ length: 9 }, (_, i) => ({
      ...action,
      title: `New ${i}`,
      path: `/new/${i}`,
      change: "added",
    }));
    const hidden = words(render({ actions: [...many, ...actions], changes }));
    expect(hidden).toMatch(/Edited\s*Changed.*New 0/u);
    expect(hidden).toContain("Changed edited");
    expect(words(render({ actions, changes }, "es"))).toContain(
      "Con este cambio la conexión tiene 8 acciones:",
    );
    expect(words(render())).not.toContain("With this update");
  });
  it("says which permissions the sign-in asks for, the new ones first and all of them in sight", () => {
    const permissions = [
      ...Array.from({ length: 7 }, (_, i) => ({ name: `old.${i}`, note: `Words ${i}` })),
      ...Array.from({ length: 6 }, (_, i) => ({ name: `new.${i}`, added: true })),
    ];
    const asks = { auth: "company_sign_in", permissions };
    const out = words(render(asks));
    expect(out).toContain("Permissions it asks for: 13");
    expect(out).toMatch(/new\.0\s*New.*new\.5\s*New/u);
    expect(out).not.toContain("old.0");
    expect(out).toContain("Show all 13");
    const few = words(render({ ...asks, permissions: permissions.slice(0, 2) }, "es"));
    expect(few).toMatch(/Permisos que pide: 2.*old\.0.*Words 0.*old\.1/u);
    expect(few).not.toContain("Ver los");
    expect(words(render({ ...asks, permissions: [] }))).toContain("the service decides which ones it gives");
    expect(words(render())).not.toContain("ermissions");
    // Its words are from outside: text, never markup.
    const html = render({ ...asks, permissions: [{ name: "x", note: "<b>safe</b>" }] });
    expect(html).toContain("&lt;b&gt;safe");
  });
  it("says when an update sends the saved keys somewhere else, or in another way", () => {
    const changes = { added: [], removed: [], changed: ["List orders"] };
    const moved = words(
      render({ changes: { ...changes, addressesBefore: ["items.example.org/a"], keyMoves: true } }),
    );
    expect(moved).toContain("Until now: items.example.org/a.");
    expect(moved).toContain("How the saved keys are sent changes too.");
    expect(words(render({ changes }))).not.toContain("saved keys");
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
