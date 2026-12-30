import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DesktopNavigation } from "./navigation";
import { detachedRoute, historyRoute, type LocalRoute, localRoute, rememberRoute } from "./router";
import { WorkZoneContent } from "./workspace";

vi.mock("next/navigation", () => import("./navigation"));
const gate = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/components/shell/module-gate", () => ({
  ModuleGate: ({ module, children }: { module: string; children: ReactNode }) =>
    gate.enabled && module === "work_zone" ? children : <span>Denied</span>,
}));
vi.mock("@/components/work-zone/work-zone-shell", () => ({
  WorkZoneShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/work-zone/session-view", () => ({
  SessionView: ({ id }: { id: string }) => (
    <button type="button" data-session={id}>
      Session controls
    </button>
  ),
}));
vi.mock("@/components/work-zone/projects/project-page", () => ({
  ProjectPage: ({ unitId, tab }: { unitId: string; tab: string }) => <div data-tab={tab}>{unitId}</div>,
}));
vi.mock("@/components/work-zone/projects/projects-index", () => ({
  ProjectsIndex: () => <p>Choose a project</p>,
}));
vi.mock("@/components/work-zone/people/people-view", () => ({ PeopleView: () => <p>People</p> }));
vi.mock("@/components/work-zone/work-zone-home", () => ({ WorkZoneHome: () => <p>Work Zone</p> }));

function markup(route: LocalRoute) {
  return renderToStaticMarkup(
    <DesktopNavigation router={{ replace: vi.fn() }} route={route}>
      <WorkZoneContent route={route} />
    </DesktopNavigation>,
  );
}

describe("installed project navigation", () => {
  it("opens the real route shapes with parameters, query, back and reload in the same document", () => {
    const project = randomUUID(),
      session = randomUUID(),
      viewer = randomUUID();
    const href = `/work-zone/projects/${project}?tab=settings`;
    const route = localRoute(href);
    expect(route?.params.unitId).toBe(project);
    expect(markup(route!)).toContain('data-tab="settings"');
    expect(markup(localRoute("/work-zone/projects")!)).toContain("Choose a project");
    expect(markup(localRoute("/work-zone/people")!)).toContain("People");
    const sessionRoute = localRoute(`/work-zone/${session}?tab=files`)!;
    const entries = [rememberRoute(route!, viewer), rememberRoute(sessionRoute, viewer)];
    const back = historyRoute(structuredClone(entries[0]), viewer);
    expect(back?.href).toBe(href);
    const reload = historyRoute(structuredClone(entries[1]), viewer);
    expect(reload?.params.id).toBe(session);
    expect(markup(reload!)).toContain(`data-session="${session}"`);
    expect(JSON.stringify(entries)).not.toMatch(/https?:|ocw-app:|window=/);
  });
  it("applies the shared Work Zone module gate to every route including a direct session link", () => {
    gate.enabled = false;
    try {
      for (const path of [
        "/work-zone",
        "/work-zone/projects",
        "/work-zone/people",
        `/work-zone/projects/${randomUUID()}`,
        `/work-zone/${randomUUID()}`,
        `/work-zone/terminal/${randomUUID()}`,
        `/work-zone/terminal/${randomUUID()}?with=${randomUUID()},${randomUUID()}`,
      ])
        expect(markup(localRoute(path)!)).toBe("<span>Denied</span>");
    } finally {
      gate.enabled = true;
    }
  });
  it("denies unknown, remote, ambiguous and detached destinations before a route mounts", () => {
    for (const path of [
      "",
      "https://other.invalid",
      "//other.invalid",
      "file:///login",
      "/work-zone/other",
      "/work-zone/terminal/other",
      `/work-zone/terminal/${randomUUID()}?with=other`,
      `/work-zone/${randomUUID()}?with=${randomUUID()}`,
      "/work-zone/%2e%2e/chat",
      "/work-zone/../chat",
      "/work-zone//people",
      "/work-zone?window=1",
      "/work-zone?window=0&window=1",
      "/work-zone?%77indow=1",
      "/work-zone?bad=%5c",
      "/work-zone#other",
      "/work-zone/%00",
      `/work-zone/projects/${randomUUID()}/tail`,
      "/api/v1/me",
      "/login?next=//outside.invalid",
      "/login?next=%2F%2Foutside.invalid",
    ]) {
      expect(localRoute(path)).toBeNull();
    }
    const viewer = randomUUID(),
      route = localRoute("/work-zone")!;
    expect(historyRoute(rememberRoute(route, viewer), randomUUID())).toBeNull();
    expect(
      historyRoute({ ...rememberRoute(route, viewer), href: "https://other.invalid" }, viewer),
    ).toBeNull();
  });
  it("guards the browser graph against server imports and unbound routes", async () => {
    const path = new URL("../../desktop/vite.workspace.mjs", import.meta.url).href;
    const { assertWorkspaceImport }: { assertWorkspaceImport: (id: string) => void } = await import(path);
    for (const specifier of [
      "server-only",
      "next/headers",
      "node:crypto",
      "next/router",
      "next/server",
      "@/app/layout",
      "@/app/(app)/work-zone/[id]/page",
      "/apps/web/app/(app)/agent/[[...slug]]/page.tsx",
      "/apps/web/app/(app)/new/page.tsx",
    ])
      expect(() => assertWorkspaceImport(specifier)).toThrow();
    for (const specifier of [
      "@/components/work-zone/session-view",
      "@/app/(app)/work-zone/layout",
      "@/app/(app)/layout",
      "@/app/(auth)/login/page",
    ])
      expect(() => assertWorkspaceImport(specifier)).not.toThrow();
    // A page bound here but missing from that list would only fail when the desktop app is packaged for a release.
    const bound = readdirSync(import.meta.dirname)
      .filter((name) => /\.tsx?$/.test(name) && !name.includes(".test."))
      .flatMap((name) => [
        ...readFileSync(join(import.meta.dirname, name), "utf8").matchAll(/["'](@\/app\/[^"']+)["']/g),
      ])
      .map(([, specifier]) => specifier!);
    expect(bound).toContain("@/app/(app)/settings/people/page");
    for (const specifier of bound) expect(() => assertWorkspaceImport(specifier), specifier).not.toThrow();
  });
});

it("accepts the three fixed, native-only bare layouts without granting them to pasted paths or history", () => {
  const id = randomUUID();
  for (const href of [
    "/agent/quick?window=quick",
    `/agent/c/${id}?window=1`,
    `/agent/${id}/files/sandbox/report%2026.html?window=1`,
    `/agent/files/shared/${id}/1/2?window=1`,
  ]) {
    const route = detachedRoute(href);
    expect(route?.href).toBe(href);
    expect(localRoute(href)).toBeNull();
    expect(historyRoute(rememberRoute(route!, ""), "")).toBeNull();
  }
  for (const href of [
    "/agent",
    "/agent?window=1",
    "/agent/quick?window=1",
    "/agent/quick?window=quick&tab=other",
    `/agent/c/${id}?window=1&window=1`,
    `https://workspace.invalid/agent/c/${id}?window=1`,
  ])
    expect(detachedRoute(href)).toBeNull();
});
