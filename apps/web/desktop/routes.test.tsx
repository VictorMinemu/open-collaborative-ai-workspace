import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { historyRoute, isPublicRoute, localRoute, rememberRoute } from "./router";

const app = fileURLToPath(new URL("../app", import.meta.url));
const pages = readdirSync(app, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /(^|\/)page\.[jt]sx?$/.test(file))
  .map(
    (file) =>
      "/" +
      file
        .split("/")
        .slice(0, -1)
        .filter((part) => !/^\(.+\)$/.test(part))
        .join("/"),
  )
  .sort();
const viewer = randomUUID();
const id = randomUUID();
function example(pattern: string) {
  return pattern
    .replace(/\/\[\[\.\.\.\w+\]\]/g, "")
    .replace("[name]", "about-ocw")
    .replace("[packId]", "everyday-work")
    .replace(/\[\w+\]/g, id);
}

describe("installed workspace page inventory", () => {
  it("detects conflicting route groups, parameter names and omitted or extra bindings", async () => {
    const shapes = pages.map((p) => p.replace(/\[\w+\]/g, "[]").replace(/\[\[\.\.\.\w+\]\]/g, "[[...]]"));
    expect(new Set(shapes).size).toBe(pages.length);
    const { installedPages } = await import("./router");
    expect(Object.keys(installedPages).sort()).toEqual(pages);
  });

  it.each(pages)("resolves %s locally and refuses untrusted history or a forbidden query", (pattern) => {
    const href = example(pattern);
    const route = localRoute(href);
    expect(route, href).not.toBeNull();
    expect(route?.pattern).toBe(pattern);
    expect(route?.kind).not.toBe("unavailable");
    const isPublic = ["/login", "/invite/[id]", "/setup", "/reset-password"].includes(pattern);
    expect(isPublicRoute(route!)).toBe(isPublic);
    const state = rememberRoute(route!, isPublic ? "" : viewer);
    expect(historyRoute(state, isPublic ? viewer : "")).toBeNull();
    expect(historyRoute(state, randomUUID())).toBeNull();
    expect(localRoute(`${href}?window=1`)).toBeNull();
    if (!isPublic) expect(historyRoute(state, viewer)?.pattern).toBe(pattern);
  });

  it("validates optional paths, static precedence and local post-login navigation", () => {
    expect(localRoute("/hr/people/import")?.kind).not.toBe("person");
    expect(localRoute(`/memory/proposals/${id}`)?.params.id).toBe(id);
    expect(localRoute(`/memory/${id}/Notes/Team%20plans.md`)?.segments).toEqual(["Notes", "Team plans.md"]);
    expect(localRoute(`/login?next=${encodeURIComponent("/settings/profile")}`)?.kind).toBe("login");
    expect(localRoute("/skills/packs/everyday-work")?.params.packId).toBe("everyday-work");
    for (const path of [
      `/memory/${id}/%2E%2E`,
      `/memory/${id}/%252e`,
      `/memory/${id}/a%2fb`,
      `/memory/${id}/%5c`,
      `/memory/${id}/%00`,
      `/memory/${id}/%`,
      "/login?next=/login",
      "/bots/not-an-id",
      "/hr/people/not-an-id",
      "/settings/other",
      "/api/v1/me",
      `/mini-apps/${id}/frame`,
      "/agent/quick",
      "/skills/packs/Everyday_Work",
      "/skills/packs/-everyday",
      "https://outside.invalid/",
    ])
      expect(localRoute(path), path).toBeNull();
  });
});

const authority = vi.hoisted(() => ({
  allowed: [] as string[],
  failed: false,
  policy: false,
  manage: false,
  operate: false,
  ownKeys: false,
}));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({
    data: { permissions: authority.allowed },
    isError: authority.failed,
    isPending: false,
    isFetching: false,
  }),
  usePermissionCheck: () => (permission: string) => authority.allowed.includes(permission),
}));
vi.mock("@/lib/approval-policy-queries", () => ({
  useApprovalPolicyAccess: () => ({ data: authority.policy }),
  canManageAny: (yes: boolean) => yes,
}));
vi.mock("@/lib/connector-queries", () => ({
  useConnectors: () => ({}),
  useShares: () => ({}),
}));
vi.mock("@/lib/keychain-queries", () => ({
  useKeychain: () => ({ data: { unit: [], personal: authority.ownKeys ? [{}] : [] } }),
}));
vi.mock("@/lib/hr-queries", () => ({
  useHrAccess: () => ({
    data: { manager: authority.manage, operator: authority.operate },
    isError: authority.failed,
  }),
}));
vi.mock("next/navigation", () => import("./navigation"));
vi.mock("next/link", () => import("./router"));
vi.mock("@/components/hr/month-run", () => ({
  MonthRun: ({ period }: { period?: string }) => <p>Period {period ?? "default"}</p>,
}));

describe("installed permission checks", () => {
  afterEach(() => {
    Object.assign(authority, {
      allowed: [],
      failed: false,
      policy: false,
      manage: false,
      operate: false,
      ownKeys: false,
    });
  });
  it("reuses the member and administrator decisions for every settings entry, including scoped leads", async () => {
    const { SettingsAccess, settingsPages } = await import("./settings");
    const { SETTINGS_SECTIONS } = await import("@/components/settings/settings-nav");
    const { ACCOUNT_SECTIONS } = await import("@/components/settings/account-nav");
    const settings = [...SETTINGS_SECTIONS, ...ACCOUNT_SECTIONS];
    expect(Object.keys(settingsPages).sort()).toEqual(pages.filter((path) => path.startsWith("/settings")));
    expect(settings.map((s) => s.href).sort()).toEqual(Object.keys(settingsPages).sort());
    const opens = (path: string) =>
      renderToStaticMarkup(
        <SettingsAccess pathname={path}>
          <strong>Protected</strong>
        </SettingsAccess>,
      ).includes("Protected");
    for (const { href, permission, access } of settings) {
      expect(opens(href), href).toBe(!permission && !access);
      authority.allowed = permission ? [permission] : [];
      authority.policy = access === "approval_policies";
      expect(opens(href), href).toBe(true);
      authority.failed = true;
      if (permission || access) expect(opens(href), href).toBe(false);
      Object.assign(authority, { allowed: [], policy: false, failed: false });
    }
    authority.ownKeys = true;
    expect(opens("/settings/keychain")).toBe(true);
    expect(opens("/settings/unknown")).toBe(false);
  });
  it("checks HR manager and operator grants before mounting each requested tab", async () => {
    const { HrAccessGate } = await import("./operations");
    const opens = (pathname: string) =>
      renderToStaticMarkup(
        <HrAccessGate pathname={pathname}>
          <b>Protected</b>
        </HrAccessGate>,
      ).includes("Protected");
    for (const path of pages.filter((p) => p.startsWith("/hr/"))) {
      expect(opens(path), path).toBe(path.startsWith("/hr/me"));
      authority.operate = true;
      expect(opens(path), path).toBe(path.startsWith("/hr/me") || path === "/hr/payouts");
      authority.operate = false;
      authority.manage = true;
      expect(opens(path), path).toBe(path !== "/hr/payouts");
      authority.failed = true;
      expect(opens(path), path).toBe(false);
      Object.assign(authority, { manage: false, failed: false });
    }
  });
  it("keeps the HR wrapper's period validation and the default month on invalid input", async () => {
    const { HrPage } = await import("./operations");
    const open = (period: string) =>
      renderToStaticMarkup(<HrPage route={localRoute(`/hr/month?period=${period}`)!} />);
    expect(open("2026-12")).toContain("Period 2026-12");
    expect(open("2026-13")).toContain("Period default");
    expect(open("2026")).toContain("Period default");
  });
  it("retains file references and validates all optional Agent subroutes", () => {
    for (const tail of [
      "meetings",
      "usage",
      "public-replies",
      `meetings/${id}`,
      "files/shared",
      `files/shared/${id}/2/7`,
      `${id}/files/sandbox/a%20b.txt`,
      `${id}/scheduled`,
      `${id}/missions`,
      `${id}/follow-ups`,
      `${id}/import`,
    ]) {
      expect(localRoute(`/agent/${tail}`)?.kind, tail).toBe("agent");
    }
    for (const tail of [
      "files/shared/no/2/7",
      `files/shared/${id}/0/7`,
      `${id}/files/sandbox/a%2fb.txt`,
      `${id}/other`,
    ]) {
      expect(localRoute(`/agent/${tail}`), tail).toBeNull();
    }
  });
});
