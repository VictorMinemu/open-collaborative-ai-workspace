import { randomUUID } from "node:crypto";
import { typedWorkspaceRoute, WORKSPACE_GENERIC_DENYLIST, workspaceOperation } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestStack } from "./testing";
import { syntheticMcpEnv } from "./testing-external-mcp";

/**
 * ADR-0115: the installed workspace reaches every member route through a typed operation or the generic member
 * fallback. This guard reads the live route registry, so a new public, cell, device or MCP route can never become a
 * generic installed operation by accident, and the denylist can never go stale. The stack runs with every optional
 * route family on (external MCP, the mini-app viewer and public origins), so routes registered only behind a setting
 * are checked too.
 */

let stack: TestStack;
beforeAll(async () => {
  stack = await startTestStack({
    env: {
      ...syntheticMcpEnv(),
      OCW_APP_VIEWER_ORIGIN: "https://viewer.ocw.test",
      OCW_APP_PUBLIC_ORIGIN: "https://public.ocw.test",
    },
  });
});
afterAll(async () => {
  await stack?.stop();
});

// A registry parameter becomes a value of its usual shape: a UUID, a skill revision, a pay period or a file name.
const sample = (url: string) =>
  url
    .split("/")
    .map((part) =>
      part === ":seq" || part === ":version"
        ? "1"
        : part === ":period"
          ? "2026-01"
          : part === ":part"
            ? "0"
            : part.startsWith(":")
              ? randomUUID()
              : part === "*"
                ? "SKILL.md"
                : part,
    )
    .join("/");
const routes = () =>
  [...stack.built.authz.routes]
    .map(([key, mode]) => {
      const [method = "", url = ""] = key.split(" ");
      return { method, url, mode };
    })
    .filter(({ method, url }) => url.startsWith("/api/v1/") && method !== "HEAD" && method !== "OPTIONS");

describe("installed generic member operations over the live route registry", () => {
  it("sees the routes registered only behind optional settings", () => {
    const keys = new Set(routes().map(({ method, url }) => `${method} ${url}`));
    for (const key of [
      "POST /api/v1/ocw-mcp",
      "GET /api/v1/me/external-mcp/callback",
      "GET /api/v1/mini-apps/viewer/abi-1",
    ])
      expect(keys.has(key), key).toBe(true);
  });

  it("keeps every provider callback out of the generic operation", () => {
    const callbacks = routes().filter(({ url }) => /\/(callback|oauth2?\/callback)$/u.test(url));
    expect(callbacks.length).toBeGreaterThanOrEqual(2);
    const generic = callbacks
      .filter(({ method, url }) => workspaceOperation(method, sample(url)) !== null)
      .map(({ method, url }) => `${method} ${url}`);
    expect(generic).toEqual([]);
  });

  it("never makes a public, cell, device or MCP route a generic installed operation", () => {
    const checked = routes().filter(({ mode }) => mode !== "user");
    expect(checked.length).toBeGreaterThan(40);
    const offending = checked
      .map(({ method, url, mode }) => ({
        key: `${mode} ${method} ${url}`,
        op: workspaceOperation(method, sample(url)),
      }))
      .filter(({ op }) => op !== null && op.scope === "member")
      .map(({ key }) => key);
    expect(offending).toEqual([]);
  });

  it("keeps every denylist entry tied to at least one registered route", () => {
    const registered = routes().map(({ url }) => url.slice("/api/v1/".length).toLowerCase());
    const stale = WORKSPACE_GENERIC_DENYLIST.filter(({ match, path }) =>
      registered.every((url) =>
        match === "exact" ? url !== path : url !== path && !url.startsWith(`${path}/`),
      ),
    ).map(({ path }) => path);
    expect(stale).toEqual([]);
  });

  it("reaches every registered member route outside the denylist", () => {
    const denied = (url: string) => {
      const path = url.slice("/api/v1/".length).toLowerCase();
      return WORKSPACE_GENERIC_DENYLIST.some((entry) =>
        entry.match === "exact"
          ? path === entry.path
          : path === entry.path || path.startsWith(`${entry.path}/`),
      );
    };
    const unreachable = routes()
      .filter(({ mode, url }) => mode === "user" && !denied(url))
      .filter(({ method, url }) => {
        const path = sample(url);
        const op = workspaceOperation(method, path);
        // A typed operation that requires its own query (or a confirmed shape) is reachable with that query.
        return op === null ? !typedWorkspaceRoute(method, path) : op.scope !== "member";
      })
      .map(({ method, url }) => `${method} ${url}`);
    expect(unreachable).toEqual([]);
  });
});
