import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkSessionDiff } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  ChangesPanel,
  changedEditorPath,
  exactChangedHandle,
  matchingChoice,
  NoGitState,
  newerObservation,
  PatchTable,
  parsePatch,
  patchChoice,
  projectHasNoGit,
  sameEditorScope,
} from "./changes-panel";

const at = "2026-11-06T00:00:00.000Z";

describe("changes panel: a project without git", () => {
  it("is decided by the device's diff (or the last live changes), never guessed from a null branch", () => {
    expect(projectHasNoGit(undefined, null)).toBe(false);
    expect(
      projectHasNoGit(
        { files: [], patch: "", truncated: false, branch: null, headSha: null, generatedAt: at },
        null,
      ),
    ).toBe(false);
    expect(
      projectHasNoGit(
        { files: [], patch: "", truncated: false, branch: null, headSha: null, generatedAt: at, git: false },
        null,
      ),
    ).toBe(true);
    expect(
      projectHasNoGit(undefined, {
        files: [],
        branch: null,
        headSha: null,
        truncated: false,
        at,
        git: false,
      }),
    ).toBe(true);
  });

  it("renders a clear No git state instead of an error or an empty diff", () => {
    const html = renderToStaticMarkup(<NoGitState />);
    expect(html).toContain('data-testid="changes-no-git"');
    expect(html).toContain("No git");
    expect(html).toContain("not tracked");
  });
});

/** WCAG relative luminance of an `oklch(L C H)` colour (OKLab → linear sRGB, clamped). */
function oklchLuminance(css: string): number {
  const m = css.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/);
  if (!m) throw new Error(`not an oklch colour: ${css}`);
  const [L, C, H] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const R = clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s);
  const G = clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s);
  const B = clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s);
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

describe("changes panel: the green counts and letters are readable small text (07.17.1.1 review WR-07)", () => {
  const css = readFileSync(join(__dirname, "../../app/globals.css"), "utf8");
  const source = readFileSync(join(__dirname, "changes-panel.tsx"), "utf8");

  it("--success-text is at least 4.5:1 on white in light mode; dark mode keeps --success", () => {
    const root = css.slice(css.indexOf(":root {"), css.indexOf("\n.dark {"));
    const light = root.match(/--success-text:\s*([^;]+);/)?.[1] ?? "";
    expect(1.05 / (oklchLuminance(light) + 0.05)).toBeGreaterThanOrEqual(4.5);
    const dark = css.slice(css.indexOf("\n.dark {"));
    expect(dark).toMatch(/--success-text:\s*var\(--success\);/);
    expect(css).toMatch(/--color-success-text:\s*var\(--success-text\);/);
    // The fill colour the badges use is not darkened.
    expect(root).toMatch(/--success:\s*oklch\(0\.65 0\.17 155\);/);
  });

  it("the Changes panel's counts and A/U letters use the text token, never the fill", () => {
    expect(source).not.toMatch(/text-success(?!-text)/);
    expect(source.match(/text-success-text/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });
});

const diffState = vi.hoisted(() => vi.fn());
vi.mock("@/lib/workzone-queries", () => ({ useDiff: diffState }));
vi.mock("@/components/local-folders/folder-status-provider", () => ({
  useFolderStatus: () => ({ bySession: new Map() }),
}));

const commitA = "a".repeat(40);
const commitB = "b".repeat(40);
const result: WorkSessionDiff = {
  projectLocalId: "local_opaque",
  baseState: "commit",
  baseSha: commitA,
  headSha: commitB,
  branch: "feature/old",
  dirty: true,
  truncated: false,
  files: [
    { path: "src/name.ts", oldPath: "src/previous.ts", status: "renamed", additions: 1, deletions: 1 },
    { path: "new-file.txt", status: "untracked", additions: 0, deletions: 0 },
  ],
  patch: "diff --git a/src/previous.ts b/src/name.ts\n@@ -1 +1 @@\n-oldItem\n+newItem\n",
  generatedAt: at,
};
function render(data: WorkSessionDiff, states: Record<string, unknown> = {}, online = true, width = 320) {
  diffState.mockReturnValue({ data, refetch: vi.fn(), ...states });
  return renderToStaticMarkup(
    <div style={{ width, fontSize: "200%" }}>
      <ChangesPanel
        sessionId="session"
        deviceOnline={online}
        repository={{ projectId: "repo", projectName: "Compiler" }}
        live={{ files: result.files, branch: "old-branch", headSha: commitB, truncated: false, at }}
      />
    </div>,
  );
}

describe("working-copy changes", () => {
  it.each([280, 1080])("keeps both revisions and keyboard controls at %i px and enlarged text", (width) => {
    const html = render(result, {}, true, width);
    for (const text of [
      "Compiler",
      "feature/old",
      "Working-copy changes",
      "At session start",
      "Current commit",
      commitA,
      commitB,
      "Uncommitted changes",
      "Untracked",
      "src/previous.ts",
      "src/name.ts",
      "newItem",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("local_opaque");
    expect(html).toContain("break-all");
    expect(html).toContain("flex-wrap");
    expect(html).toContain('aria-label="Refresh changes"');
    expect(html).toMatch(/<button[^>]*aria-expanded="true"/);
    expect(html).toContain('aria-controls="');
    expect(html).toContain('href="#diff-src%2Fname.ts"');
    expect(html).not.toContain('href="#diff-new-file.txt"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("overflow-x-auto");
  });

  const clean = { ...result, files: [], patch: "", dirty: false };
  it("wraps readable status labels at word boundaries and permits a long revision to fit", () => {
    const html = render(
      { ...clean, branch: null, baseState: undefined, baseSha: undefined, headSha: null },
      {},
      true,
      280,
    );
    const rows = [...(html + render(result)).matchAll(/<dd class="([^"]+)">([^<]+)<\/dd>/g)];
    for (const status of [
      "Branch unknown",
      "Unknown starting commit",
      "Current commit unknown",
      commitA,
      commitB,
    ]) {
      const row = rows.find((match) => match[2] === status);
      expect(row?.[1], status).toContain("[overflow-wrap:anywhere]");
      expect(row?.[1], status).not.toContain("break-all");
    }
  });
  it("labels detached HEAD, unborn history and a legacy unknown without inferring the starting commit", () => {
    expect(render({ ...clean, branch: null })).toContain("Detached HEAD");
    const unborn = render({
      ...clean,
      branch: "main",
      baseState: "unborn",
      baseSha: undefined,
      headSha: null,
    });
    expect(unborn).toContain("No commits at start");
    expect(unborn).toContain("No commits yet");
    expect(unborn).not.toContain("Detached HEAD");
    const historical = render({ ...clean, baseState: undefined, baseSha: undefined, dirty: undefined });
    expect(historical).toContain("Unknown starting commit");
    expect(historical).not.toContain("Working copy is clean");
    expect(render(clean)).toContain("Working copy is clean");
  });
  it("reports the unresolved index even when the affected rows were truncated", () => {
    const html = render({ ...clean, dirty: true, conflict: true, truncated: true });
    expect(html).toContain("Unresolved conflicts");
    expect(html).not.toContain("Working copy is clean");
    expect(render({ ...result, conflict: false })).not.toContain("Unresolved conflicts");
    expect(render(result)).not.toContain("Unresolved conflicts");
  });
  it("never describes a truncated or dirty empty list as clean", () => {
    for (const data of [
      { ...clean, truncated: true },
      { ...clean, dirty: true },
    ]) {
      const html = render(data);
      expect(html).not.toContain("Working copy is clean");
      expect(html).not.toContain("No changes yet");
    }
    expect(render({ ...clean, truncated: true })).toContain("Partial results");
  });
  it("distinguishes no Git from an unavailable checkout", () => {
    const noGit = render({
      ...clean,
      git: false,
      baseState: "non_git",
      baseSha: undefined,
      branch: null,
      headSha: null,
    });
    expect(noGit).toContain("No git");
    expect(noGit).not.toContain("Unknown starting commit");
    const gone = render(result, {
      isError: true,
      error: new ApiRequestError(409, "checkout_unavailable", "private detail"),
    });
    expect(gone).toContain("Working copy unavailable");
    expect(gone).not.toContain("No git");
    expect(gone).not.toContain("private detail");
  });
  it("hides private summaries, branch names and patches during refresh, disconnection and withdrawal", () => {
    for (const html of [
      render(result, { isFetching: true }),
      render(result, {}, false),
      ...[401, 403, 404].map((status) =>
        render(result, { isError: true, error: new ApiRequestError(status, "denied", "private detail") }),
      ),
    ]) {
      for (const secret of [
        "src/name.ts",
        "old-branch",
        "feature/old",
        "newItem",
        commitA,
        commitB,
        "private detail",
      ])
        expect(html).not.toContain(secret);
    }
  });
  it("keeps private folder sessions out of the checkout read path", () => {
    diffState.mockClear();
    const html = renderToStaticMarkup(
      <ChangesPanel privateFolder sessionId="private" live={null} deviceOnline />,
    );
    expect(html).toContain("original computer owner");
    expect(diffState).not.toHaveBeenCalled();
  });
});

describe("one working-copy comparison", () => {
  it("starts unified and offers one named layout selector and the mapped file", () => {
    diffState.mockClear();
    const html = render(result);
    expect(diffState).toHaveBeenCalledTimes(1);
    expect(html).toContain("Patch layout");
    expect(html).toContain("Unified");
    expect(html).toContain("Side by side");
    expect(html).toContain('data-layout="unified"');
    expect(html).toContain('aria-current="location"');
    expect(html).toContain("Old line 1");
    expect(html).toContain("New line 1");
  });

  it("pairs replacements in split view and explicitly names empty cells", () => {
    const [file] = parsePatch(`${result.patch.replace("@@ -1 +1 @@", "@@ -1 +1,2 @@")}+nextItem\n`, [
      { ...result.files[0]!, additions: 2 },
    ]);
    const html = renderToStaticMarkup(<PatchTable file={file!} layout="split" />);
    expect(html).toContain('data-layout="split"');
    expect(html).toContain("No old line");
    expect(html).toContain("New line 2");
    expect(html).toContain("Deleted");
    expect(html).toContain("Added");
    expect(html).toContain("oldItem");
    expect(html).toContain("nextItem");
  });
});

describe("patch freshness", () => {
  it("invalidates an equal-count edit once on its newer observation", () => {
    const first = {
      at,
      files: result.files,
      headSha: result.headSha,
      branch: result.branch,
      truncated: false,
    };
    const next = { ...first, at: "2026-11-06T00:00:00.001Z" };
    expect(newerObservation(first.at, next)).toBe(true);
    expect(newerObservation(next.at, next)).toBe(false);
    expect(newerObservation(next.at, first)).toBe(false);
    expect(newerObservation(next.at, null)).toBe(false);
    const fresh = render({
      ...result,
      generatedAt: next.at,
      patch: result.patch.replace("newItem", "freshItem"),
    });
    expect(fresh).toContain("freshItem");
    expect(fresh).not.toContain("newItem");
  });
  it("retains only the exact permitted file on the same branch, comparison and revision", () => {
    const target = result.files[0]!;
    const choice = patchChoice(result, target);
    expect(matchingChoice(choice, { ...result, generatedAt: "2026-11-06T00:00:01.123Z" }, [target])).toBe(
      true,
    );
    for (const snapshot of [
      { ...result, branch: "feature/new" },
      { ...result, headSha: commitA },
      { ...result, baseSha: commitB },
      { ...result, projectLocalId: "new" },
      { ...result, files: [] },
      { ...result, files: [{ ...target, oldPath: "other" }] },
      { ...result, files: [{ ...target, path: "src/name.ts.bak" }] },
    ])
      expect(matchingChoice(choice, snapshot, snapshot.files)).toBe(false);
    expect(matchingChoice(choice, result, [])).toBe(false);
  });
  it("withholds unmatched names and patch bodies, while keeping eligible metadata and partial notices", () => {
    const forged = render({
      ...result,
      patch: result.patch.replace("b/src/name.ts", "b/unlisted.txt"),
      truncated: true,
    });
    expect(forged).toContain("Partial results");
    expect(forged).toContain("Patch unavailable");
    expect(forged).toContain("src/name.ts");
    expect(forged).not.toContain("unlisted");
    expect(forged).not.toContain("newItem");
    expect(forged).not.toContain('href="#diff-');
    const malformed = render({ ...result, files: [{ ...result.files[0]!, path: "../escape" }] });
    expect(malformed).not.toContain("escape");
    expect(malformed).not.toContain("newItem");
    const code = render({ ...result, patch: result.patch.replace("newItem", "<script>hello</script>") });
    expect(code).not.toContain("<script>");
    expect(code).toContain("&lt;script&gt;");
  });
  it("labels a binary report, never offering an empty layout switch", () => {
    const html = render({
      ...result,
      files: [{ path: "asset", status: "added", additions: 0, deletions: 0 }],
      patch: "diff --git a/asset b/asset\nnew file mode 100644\nBinary files /dev/null and b/asset differ\n",
    });
    expect(html).toContain("Binary file");
    expect(html).not.toContain("Side by side");
  });
});

describe("editor targets from authenticated change metadata", () => {
  it("allows the exact current name and never a deleted row, former name or patch-only target", () => {
    const file = result.files[0]!;
    expect(changedEditorPath(result.files, file.path)).toBe(file.path);
    expect(changedEditorPath(result.files, file.oldPath!)).toBeNull();
    expect(changedEditorPath(result.files, "new-file.txt")).toBe("new-file.txt");
    expect(changedEditorPath([{ ...file, status: "deleted", oldPath: undefined }], file.path)).toBeNull();
    expect(changedEditorPath([file, file], file.path)).toBeNull();
    const forged = {
      ...result,
      patch: "diff --git a/injected b/injected\n--- a/injected\n+++ b/injected\n@@ -1 +1 @@\n-x\n+y\n",
    };
    expect(changedEditorPath(forged.files, "injected")).toBeNull();
    expect(render(forged)).not.toMatch(/Open in editor|data-ocw-editor-action/);
  });

  it("discards a selected name on checkout, account or access changes even when the session id stays the same", () => {
    const controller = new AbortController();
    const scope = {
      id: crypto.randomUUID(),
      viewer: "synthetic",
      generation: 1,
      login: 1,
      signal: controller.signal,
      current: () => true,
    };
    const original = { scope, checkoutGeneration: crypto.randomUUID(), canMention: true };
    expect(sameEditorScope(original, { ...original })).toBe(true);
    expect(sameEditorScope(original, { ...original, checkoutGeneration: crypto.randomUUID() })).toBe(false);
    expect(sameEditorScope(original, { ...original, scope: { ...scope, login: 2 } })).toBe(false);
    expect(sameEditorScope(original, { ...original, canMention: false })).toBe(false);
    expect(sameEditorScope(original, undefined)).toBe(false);
    controller.abort();
    expect(sameEditorScope(original, original)).toBe(false);
  });

  it("requires one exact file among prefix hits, including case and Unicode", () => {
    const path = "docs/Design 文.md";
    const selection = {
      path,
      handle: "a".repeat(168),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    const prefix = { ...selection, path: `${path}.old`, handle: "b".repeat(168) };
    expect(exactChangedHandle([prefix, selection], path)).toEqual(selection.handle);
    expect(exactChangedHandle([prefix], path)).toBeNull();
    expect(exactChangedHandle([selection], path.toLowerCase())).toBeNull();
    expect(exactChangedHandle([selection, { ...selection, handle: prefix.handle }], path)).toBeNull();
  });
});
