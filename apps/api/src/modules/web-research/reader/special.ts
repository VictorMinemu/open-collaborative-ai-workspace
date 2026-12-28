import { WEB_LIMITS, WebUrl } from "@ocw/contracts";
import { z } from "zod";
import type { Core } from "../../../core";
import { providerFetch } from "../http";
import { takeProviderToken } from "../limits";
import { json } from "../providers/adapter";
import { providerBaseUrl } from "../providers/base-url";
import { extractPage } from "./extract";
import { cleanText } from "./sanitize";

export type SpecialRoute =
  | { kind: "readme" | "issue" | "raw" | "commits"; path: string }
  | { kind: "post"; url: string }
  | { kind: "pdf" };

export function specialRoute(raw: string): SpecialRoute | null {
  if (!WebUrl.safeParse(raw).success) return null;
  const url = new URL(raw);
  if (url.port) return null;
  const hostname = url.hostname.replace(/^www\./u, "");
  const [, owner, repo, kind, ref, ...rest] = url.pathname.replace(/\/$/u, "").split("/");
  if (
    hostname === "github.com" &&
    owner &&
    repo &&
    /^[a-z\d-]{1,39}$/iu.test(owner) &&
    /^[a-z\d._-]{1,100}$/iu.test(repo)
  ) {
    const project = `/${owner}/${repo}`;
    if (!kind && !ref && !rest.length) return { kind: "readme", path: `/repos${project}/readme` };
    if ((kind === "issues" || kind === "pull") && ref && /^\d+$/u.test(ref) && !rest.length)
      return { kind: "issue", path: `/repos${project}/issues/${ref}` };
    // GitHub's robots.txt refuses /commits pages. Its public API is the supported way to read the history.
    if (kind === "commits" && !rest.length && (!ref || /^[\w.-]+$/u.test(ref)))
      return {
        kind: "commits",
        path: `/repos${project}/commits?${new URLSearchParams({ ...(ref ? { sha: ref } : {}), per_page: "50" })}`,
      };
    if (kind === "blob" && ref && rest.length && [ref, ...rest].every((s) => /^(?:[\w.~-]|%20)+$/u.test(s))) {
      return { kind: "raw", path: `${project}/${ref}/${rest.join("/")}` };
    }
  }
  if (
    (hostname === "twitter.com" || hostname === "x.com") &&
    owner &&
    /^[a-z\d_]{1,15}$/iu.test(owner) &&
    repo === "status" &&
    kind &&
    /^\d+$/u.test(kind) &&
    !ref &&
    !rest.length
  ) {
    return { kind: "post", url: `https://x.com/${owner}/status/${kind}` };
  }
  return /\.pdf$/iu.test(url.pathname) ? { kind: "pdf" } : null;
}

const issue = z.object({ title: z.string(), body: z.string().nullable() });
const commits = z.array(
  z.object({
    sha: z.string(),
    commit: z.object({
      message: z.string(),
      author: z.object({ name: z.string(), date: z.string() }).nullable(),
    }),
  }),
);
const post = z.object({ author_name: z.string(), html: z.string() });
export interface SpecialPage {
  title: string;
  text: string;
  contentType: string;
}

export async function readSpecial(core: Pick<Core, "env" | "bus">, raw: string): Promise<SpecialPage | null> {
  const route = specialRoute(raw);
  if (!route || route.kind === "pdf" || core.env.OCW_WEB_RESEARCH === "off") return null;
  const isPost = route.kind === "post";
  const id = isPost ? "x_oembed" : route.kind === "raw" ? "github_raw" : "github";
  const base = providerBaseUrl(core.env, id);
  const release = await takeProviderToken(
    core.bus.pub,
    isPost ? "x_oembed" : "github_read",
    isPost ? { perSecond: 2 } : { perHour: 60 },
  );
  if (!release) return null;
  try {
    const target =
      route.kind === "post"
        ? `${base}/oembed?${new URLSearchParams({ url: route.url, omit_script: "1", dnt: "true" })}`
        : `${base}${route.path}`;
    const response = await providerFetch(core, target, {
      accept:
        route.kind === "readme"
          ? "application/vnd.github.raw+json"
          : route.kind === "raw"
            ? "text/plain"
            : "application/json",
      maxBytes: WEB_LIMITS.bodyMaxBytes,
      timeoutMs: WEB_LIMITS.hopTimeoutMs,
      github: id === "github",
    });
    if (!response.ok) return null;
    if (route.kind === "post") {
      const parsed = post.safeParse(json(response.text));
      if (!parsed.success) return null;
      const html = Buffer.from(`<html><body><article>${parsed.data.html}</article></body></html>`);
      const result = await extractPage(html, "text/html", route.url);
      return result.ok && result.text
        ? { text: result.text, title: cleanText(parsed.data.author_name), contentType: "text/plain" }
        : null;
    }
    if (route.kind === "issue") {
      const parsed = issue.safeParse(json(response.text));
      if (!parsed.success) return null;
      return {
        title: cleanText(parsed.data.title),
        text: cleanText(parsed.data.body ?? ""),
        contentType: "text/markdown",
      };
    }
    if (route.kind === "commits") {
      const parsed = commits.safeParse(json(response.text));
      if (!parsed.success) return null;
      return {
        title: "Commits",
        // The API also returns authors' email addresses. Never pass them on.
        text: parsed.data
          .map(({ sha, commit }) => {
            const subject = cleanText(commit.message.split("\n", 1)[0] ?? "");
            const by = commit.author ? `${commit.author.date} ${cleanText(commit.author.name)}: ` : "";
            return `- ${sha.slice(0, 10)} ${by}${subject}`;
          })
          .join("\n"),
        contentType: "text/markdown",
      };
    }
    return {
      title: route.path.split("/").at(-1) ?? "",
      text: cleanText(response.text),
      contentType: "text/markdown",
    };
  } finally {
    await release();
  }
}
