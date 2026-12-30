import { Id, WorkspaceHistory } from "@ocw/contracts";
import {
  type AnchorHTMLAttributes,
  type MouseEvent,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from "react";
import { resolveAgentRoute } from "@/components/agent/model";
import { windowChatId } from "@/lib/chat-window";
import { parseSharedRoute } from "@/lib/file-refs";
import { windowFileRef } from "@/lib/file-window";
import { windowQuick } from "@/lib/quick-chat";
import { safeNext } from "@/lib/safe-next";
import { useRouter } from "./navigation";

// Deliberately explicit. The page-inventory test checks every path against the web tree.
// Dynamic entries match only after an exact path, including static siblings such as people/import.
export const installedPages = {
  "/": "home",
  "/agent/[[...slug]]": "agent",
  "/approvals": "approvals",
  "/approvals/[id]": "approvals",
  "/bots": "bots",
  "/bots/[agentId]": "bots",
  "/bots/automations": "bots",
  "/chat": "chat",
  "/chat/[channelId]": "channel",
  "/chat/ai": "ai",
  "/chat/ai/[chatId]": "ai",
  "/chat/ai/incognito": "ai",
  "/chat/ai/new": "ai",
  "/chat/all": "chat",
  "/chat/dm/[conversationId]": "dm",
  "/chat/mentions": "chat",
  "/chat/saved": "chat",
  "/chat/threads": "chat",
  "/connectors/[serverId]": "connectors",
  "/hr": "hr",
  "/hr/absences": "hr",
  "/hr/me": "hr",
  "/hr/me/profile": "hr",
  "/hr/me/time": "hr",
  "/hr/me/time-off": "hr",
  "/hr/month": "hr",
  "/hr/payouts": "hr",
  "/hr/people": "hr",
  "/hr/people/[personId]": "hr",
  "/hr/people/import": "hr",
  "/hr/settings": "hr",
  "/hr/time": "hr",
  "/invite/[id]": "invite",
  "/login": "login",
  "/memory": "memory",
  "/memory/[scopeId]/[[...path]]": "memory",
  "/memory/proposals": "memory",
  "/memory/proposals/[id]": "memory",
  "/messaging": "messaging",
  "/mini-apps": "mini-apps",
  "/mini-apps/[appId]": "mini-apps",
  "/reset-password": "reset",
  "/search": "search",
  "/settings": "settings",
  "/settings/account-pool": "settings",
  "/settings/ai-chat": "settings",
  "/settings/appearance": "settings",
  "/settings/approval-policies": "settings",
  "/settings/bot-policy": "settings",
  "/settings/bots-runtime": "settings",
  "/settings/company-appearance": "settings",
  "/settings/connections": "settings",
  "/settings/devices": "settings",
  "/settings/dictation": "settings",
  "/settings/dictation-language": "settings",
  "/settings/digest": "settings",
  "/settings/keychain": "settings",
  "/settings/marketplace": "settings",
  "/settings/mcp-servers": "settings",
  "/settings/messaging": "settings",
  "/settings/models": "settings",
  "/settings/modules": "settings",
  "/settings/notifications": "settings",
  "/settings/organization": "settings",
  "/settings/people": "settings",
  "/settings/profile": "settings",
  "/settings/sandbox": "settings",
  "/settings/search": "settings",
  "/settings/security": "settings",
  "/settings/web-search": "settings",
  "/settings/work-zone": "settings",
  "/settings/work-zone-policy": "settings",
  "/setup": "setup",
  "/share/ai/[shareId]": "ai",
  "/skills": "skills",
  "/skills/[skillId]": "skills",
  "/skills/builtin/[name]": "skills",
  "/skills/import": "skills",
  "/skills/new": "skills",
  "/skills/packs/[packId]": "skills",
  "/teams": "teams",
  "/teams/[unitId]": "teams",
  "/work-zone": "work-home",
  "/work-zone/[id]": "work-session",
  "/work-zone/people": "work-people",
  "/work-zone/terminal/[id]": "work-terminal",
  "/work-zone/projects": "work-projects",
  "/work-zone/projects/[unitId]": "work-project",
} as const;
type Page = keyof typeof installedPages;
const dynamicPages = (Object.keys(installedPages) as Page[]).filter((p) => p.includes("["));
export interface LocalRoute {
  kind: (typeof installedPages)[Page] | "unavailable";
  pattern?: Page;
  segments?: string[];
  href: string;
  pathname: string;
  search: URLSearchParams;
  params: Record<string, string>;
}
const validId = (part: string | undefined): part is string => Id.safeParse(part).success;
const invalid = (part: string) =>
  /[\\#]/.test(part) || Array.from(part).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);

function safeSegment(encoded: string) {
  try {
    const part = decodeURIComponent(encoded);
    if (!part || part === "." || part === ".." || invalid(part) || /[%/?]/.test(part)) return null;
    return part;
  } catch {
    return null;
  }
}

function matchPage(pattern: Page, parts: string[]) {
  const params: Record<string, string> = {};
  const expected = pattern.slice(1).split("/");
  for (const [i, key] of expected.entries()) {
    if (key.startsWith("[[...")) {
      const segments: string[] = [];
      for (const part of parts.slice(i)) {
        const value = safeSegment(part);
        if (!value) return null;
        segments.push(value);
      }
      return { pattern, params, segments };
    }
    const value = parts[i];
    if (!key.startsWith("[")) {
      if (key !== value) return null;
      continue;
    }
    // A built-in skill's name and a pack id (07.45) are slugs; every other parameter is an id.
    const slug = key === "[name]" || key === "[packId]";
    if (!value || !(slug ? /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) : validId(value))) return null;
    params[key.slice(1, -1)] = value;
  }
  return parts.length === expected.length ? { pattern, params } : null;
}

function binding(pathname: string, parts: string[]) {
  if (Object.hasOwn(installedPages, pathname))
    return { pattern: pathname as Page, params: {} as Record<string, string> };
  const matches = dynamicPages.flatMap((pattern) => matchPage(pattern, parts) ?? []);
  return matches.length === 1 ? matches[0] : null;
}

function option(pathname: string, name: string, value: string) {
  if (pathname === "/search" && ["q", "in", "from", "after", "before"].includes(name))
    return value.length <= 500;
  if (pathname.startsWith("/skills")) {
    if (name === "q") return value.length <= 500;
    if (name === "path") return value.split("/").every((p) => !!safeSegment(p));
    if (name === "compare") return /^\d{1,9}\.\.\d{1,9}$/.test(value);
    if (name === "v") return /^[1-9]\d{0,8}$/.test(value);
    if (["update", "improvement"].includes(name)) return validId(value);
  }
  if (
    pathname.startsWith("/hr/") &&
    ["period", "month", "group", "absence", "fix", "start", "only"].includes(name)
  )
    return /^[\w-]{1,80}$/.test(value);
  if (pathname.startsWith("/agent/") && ["edit", "task", "id", "alert", "source"].includes(name))
    return /^[\w-]{1,80}$/.test(value);
  if (pathname === "/settings/approval-policies") {
    if (name === "scope") return validId(value) || value === "org";
    if (name === "history") return value === "1";
  }
  if (pathname === "/settings/connections") {
    if (name === "proposals") return value === "1";
    if (["connector", "share", "account", "key"].includes(name)) return validId(value);
  }
  if (pathname.startsWith("/work-zone/terminal/") && name === "with") return value.split(",").every(validId);
  if (pathname === "/settings/devices" && name === "add") return value === "1";
  return (
    ["tab", "person", "device", "project", "prompt", "view", "box", "kind", "filter"].includes(name) &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(value)
  );
}

/** The native registry alone selects a bare window. Never accept these
 * options from a link, remembered history, or a renderer navigation. */
export function detachedRoute(href: string): LocalRoute | null {
  if (typeof href !== "string" || !href.startsWith("/agent/") || href.length > 8192 || invalid(href))
    return null;
  const [pathname, query, ...rest] = href.split("?");
  if (!pathname || rest.length || (query !== "window=1" && query !== "window=quick")) return null;
  const search = new URLSearchParams(query);
  const layout = search.get("window");
  const shared =
    layout === "1" &&
    pathname.startsWith("/agent/files/shared/") &&
    parseSharedRoute(pathname.split("/").slice(2));
  if (
    !windowQuick(pathname, layout) &&
    !windowChatId(pathname, layout) &&
    !windowFileRef(pathname, layout) &&
    !shared
  )
    return null;
  return { kind: "agent", pattern: "/agent/[[...slug]]", pathname, href, search, params: {} };
}

/** A closed set of client routes. Do not let URL normalization turn a rejected path into an allowed one. */
export function localRoute(href: string): LocalRoute | null {
  if (
    typeof href !== "string" ||
    href.length > 2048 ||
    !href.startsWith("/") ||
    href.startsWith("//") ||
    invalid(href)
  )
    return null;
  const idx = href.indexOf("?");
  const pathname = idx === -1 ? href : href.slice(0, idx);
  if (pathname.includes("//")) return null;
  const parts = pathname.slice(1).split("/");
  const search = new URLSearchParams(idx === -1 ? "" : href.slice(idx + 1));
  const matched = binding(pathname, parts);
  if (!matched) return null;
  const { pattern, params } = matched;
  const kind = installedPages[pattern];
  if (kind === "agent") {
    const slug = parts.slice(1);
    const target = resolveAgentRoute(slug, search.get("agent"));
    if (
      target.kind === "quick" ||
      (target.kind === "unknown" && pathname !== "/agent/files/shared" && !parseSharedRoute(slug))
    )
      return null;
    if (pathname.includes("%") && (target.kind !== "files" || parts.slice(0, 4).some((p) => p.includes("%"))))
      return null;
  }
  if (kind === "invite" || kind === "setup" || kind === "home") {
    if (search.size) return null;
  }
  if (kind === "chat" && parts[1]) params.view = parts[1];
  if (kind === "ai" && parts[1] === "ai" && parts[2]) params.chatId = parts[2];
  if (search.size > 16) return null;
  for (const [name, value] of search) {
    if (
      !/^[A-Za-z][A-Za-z0-9_-]{0,32}$/.test(name) ||
      search.getAll(name).length !== 1 ||
      invalid(value) ||
      name === "window"
    )
      return null;
    if (name === "next") {
      if (
        pathname !== "/login" ||
        /^\/(?:login|setup|invite|reset-password)(?:[/?]|$)/.test(value) ||
        safeNext(value, "https://workspace.invalid") !== value ||
        !localRoute(value)
      )
        return null;
    } else if (name === "token" || name === "error") {
      if (pathname !== "/reset-password" || !/^[a-zA-Z0-9_.~-]{1,512}$/.test(value)) return null;
    } else if (name === "m") {
      const chat = parts[0] === "chat" && (validId(parts[1]) || (parts[1] === "dm" && validId(parts[2])));
      const agent =
        parts[0] === "agent" && ["chat", "chatById"].includes(resolveAgentRoute(parts.slice(1)).kind);
      if (!validId(value) || (!chat && !agent)) return null;
    } else if (name === "review" || name === "draft") {
      const review =
        (name === "review" && pathname === "/agent/approvals") ||
        pattern === "/mini-apps/[appId]" ||
        pattern === "/skills/[skillId]" ||
        pathname === "/skills/import";
      if (!review || !validId(value)) return null;
    } else if (["message", "thread", "anchor", "col", "agent", "focus", "notice", "jump"].includes(name)) {
      if (!validId(value)) return null;
    } else if (!option(pathname, name, value)) return null;
  }
  return { kind, href, pathname, search, ...matched };
}

export function rememberRoute(route: LocalRoute, viewer: string) {
  const sensitive = route.kind === "invite" || route.kind === "reset";
  return { version: 1 as const, viewer, href: sensitive ? "/login" : route.href };
}
export function historyRoute(input: unknown, viewer: string) {
  const checked = WorkspaceHistory.safeParse(input);
  if (!checked.success || checked.data.viewer !== viewer) return null;
  const route = localRoute(checked.data.href);
  if (!route || route.kind === "invite" || route.kind === "reset" || isPublicRoute(route) === !!viewer)
    return null;
  return route;
}
const unavailable: LocalRoute = {
  kind: "unavailable",
  href: "/unavailable",
  pathname: "/unavailable",
  search: new URLSearchParams(),
  params: {},
};
export const home = "/chat";
export function isPublicRoute(route: LocalRoute) {
  return ["login", "invite", "setup", "reset"].includes(route.kind);
}
export function signedInRoute(viewer: string) {
  const previous = historyRoute(window.history.state, viewer);
  if (previous) return previous;
  const requested = historyRoute(window.history.state, "")?.search.get("next");
  return localRoute(requested ?? home)!;
}

/** Keep the trusted document address unchanged. History stores only a validated client destination. */
export function useInstalledRouter(viewer: string, live: RefObject<boolean>, detached?: LocalRoute) {
  const restore = () =>
    detached ??
    (viewer ? signedInRoute(viewer) : (historyRoute(window.history.state, "") ?? localRoute("/login")!));
  const [route, setRoute] = useState(restore);
  const router = useMemo(() => {
    const go = (href: string, replace: boolean) => {
      if (!live.current || detached) return;
      const target = localRoute(href) ?? unavailable;
      let next = target;
      if (viewer && isPublicRoute(target)) next = localRoute(home)!;
      else if (!viewer && !isPublicRoute(target))
        next = localRoute(`/login?next=${encodeURIComponent(target.href)}`) ?? localRoute("/login")!;
      window.history[replace ? "replaceState" : "pushState"](rememberRoute(next, viewer), "");
      setRoute(next);
    };
    return {
      push: (href: string) => go(href, false),
      replace: (href: string) => go(href, true),
      back: () => {
        if (live.current && !detached) window.history.back();
      },
      forward: () => {
        if (live.current && !detached) window.history.forward();
      },
      refresh: () => {
        if (live.current) window.location.reload();
      },
      prefetch: () => {},
    };
  }, [viewer, live, detached]);
  useEffect(() => {
    if (detached) return;
    const pop = () =>
      setRoute(historyRoute(window.history.state, viewer) ?? localRoute(viewer ? home : "/login")!);
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [viewer, detached]);
  useEffect(() => {
    if (!detached && viewer && !historyRoute(window.history.state, viewer))
      window.history.replaceState(rememberRoute(route, viewer), "");
    const main = document.getElementById("installed-route");
    if (main && route.kind !== "login") main.focus({ preventScroll: true });
  }, [viewer, route, detached]);
  return { route, router };
}

interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  replace?: boolean;
  prefetch?: boolean | null;
  scroll?: boolean;
}
export default function Link({
  href,
  replace,
  prefetch: _prefetch,
  scroll: _scroll,
  onClick,
  ...props
}: LinkProps) {
  const router = useRouter();
  const target = typeof href === "string" ? localRoute(href) : null;
  const activate = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (replace) router.replace(target?.href ?? "/unavailable");
    else router.push(target?.href ?? "/unavailable");
  };
  return <a {...props} href={target?.href ?? "/unavailable"} onClick={activate} />;
}
