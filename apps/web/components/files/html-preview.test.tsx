import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  createPreviewTokenController,
  FRAME_TIMEOUT_MS,
  HtmlPreview,
  HtmlPreviewView,
  type PreviewState,
  REMINT_AFTER_MS,
} from "./html-preview";

/**
 * The isolated HTML preview (07.25-10; D-13, D-14, D-16, UI-SPEC § 6): a script-only, opaque-origin frame whose `src` is
 * only an API-minted URL, re-minted every 100 s and on Reload, with every § 6.3 state worded as specified. Views render
 * to static markup in node (no DOM); the token controller is framework-free and runs on fake timers.
 */

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const URL_A = "https://api.example.com/api/v1/files/preview?t=aaa&v=1";
const URL_B = "https://api.example.com/api/v1/files/preview?t=bbb&v=1";
const FORBIDDEN = [
  "allow-same-origin",
  "allow-top-navigation",
  "allow-popups",
  "allow-forms",
  "allow-modals",
];

const minted = (url: string) => ({ url, expiresAt: new Date(Date.now() + 120_000).toISOString() });

const view = (state: PreviewState, over: Partial<Parameters<typeof HtmlPreviewView>[0]> = {}) =>
  decode(
    renderToStaticMarkup(
      <HtmlPreviewView
        name="report.html"
        state={state}
        tooLarge={null}
        onReload={() => {}}
        onFrameLoad={() => {}}
        {...over}
      />,
    ),
  );

const ready = (url = URL_A, loaded = true): PreviewState => ({ status: "ready", url, loaded });

/** A controller on the real `setTimeout` (faked by vitest) recording every state it reports. */
function controller(mint: () => Promise<{ url: string; expiresAt: string }>) {
  const states: PreviewState[] = [];
  const ctrl = createPreviewTokenController({ mint, onState: (s) => states.push(s) });
  return { ctrl, states, last: () => states.at(-1) };
}

describe("HtmlPreviewView", () => {
  it("the iframe's sandbox attribute is exactly allow-scripts and referrerPolicy is no-referrer", () => {
    const html = view(ready());
    expect(html.match(/<iframe/g)).toHaveLength(1);
    expect(html.match(/sandbox="([^"]*)"/)?.[1]).toBe("allow-scripts");
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).toContain('title="Preview of report.html"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('data-testid="html-preview"');
    expect(html).toContain("bg-white");
    for (const token of FORBIDDEN) expect(html).not.toContain(token);
  });

  it("src is the minted URL, never srcdoc", () => {
    const html = view(ready());
    expect(html).toContain(`src="${URL_A}"`);
    expect(html).not.toMatch(/srcdoc/i);
  });

  it("the note row says This preview can't load anything from the internet", () => {
    const html = view(ready());
    expect(html).toMatch(
      /<div[^>]*data-testid="html-note"[^>]*>.*This preview can't load anything from the internet\..*<\/div>/s,
    );
    expect(html).toContain('aria-label="Reload preview"');
    expect(html).toContain('data-testid="html-reload"');
  });

  it("loading shows a skeleton with aria-busy", () => {
    const html = view({ status: "loading", url: null, loaded: false });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain("<iframe");
  });

  it("a frame that has not loaded yet is in place under the skeleton, marked busy", () => {
    const html = view(ready(URL_A, false));
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain(`src="${URL_A}"`);
    expect(view(ready())).not.toContain('aria-busy="true"');
  });

  it("too large shows the too-large state with Download and no frame", () => {
    const html = view(
      { status: "loading", url: null, loaded: false },
      { tooLarge: { size: 3 * 1024 * 1024, onViewCode: () => {}, onDownload: () => {} } },
    );
    expect(html).toContain("This page is too large to preview (3 MB). Download it or view the code.");
    expect(html).toContain("View code");
    expect(html).toContain("Download");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain('aria-busy="true"');
    // Nothing to reload: no token is ever minted for a page over the limit.
    expect(html).not.toContain('data-testid="html-reload"');
  });

  it("a 410 preview_file_changed state shows This file changed. Reload the preview.", () => {
    const html = view({ status: "changed", url: null, loaded: false });
    expect(html).toContain("This file changed. Reload the preview.");
    expect(html).toMatch(/<button[^>]*>.*Reload<\/button>/s);
    expect(html).not.toContain("<iframe");
  });

  it("a gone state shows This file isn't available anymore.", () => {
    const html = view({ status: "gone", url: null, loaded: false });
    expect(html).toContain("This file isn't available anymore.");
    expect(html).not.toContain("<iframe");
  });

  it("an error state shows Couldn't load the preview. Try again. with Try again", () => {
    const html = view({ status: "error", url: null, loaded: false });
    expect(html).toContain("Couldn't load the preview. Try again.");
    expect(html).toMatch(/<button[^>]*>.*Try again<\/button>/s);
    expect(html).not.toContain("<iframe");
  });
});

describe("HtmlPreview", () => {
  it("starts loading: a busy skeleton, no frame before a URL is minted", () => {
    const html = decode(
      renderToStaticMarkup(
        <HtmlPreview name="report.html" mint={() => new Promise(() => {})} tooLarge={null} />,
      ),
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-testid="html-note"');
    expect(html).not.toContain("<iframe");
  });

  it("too large renders no frame", () => {
    const mint = vi.fn(() => Promise.resolve(minted(URL_A)));
    const html = decode(
      renderToStaticMarkup(
        <HtmlPreview
          name="big.html"
          mint={mint}
          tooLarge={{ size: 2_500_000, onViewCode: () => {}, onDownload: () => {} }}
        />,
      ),
    );
    expect(html).toContain("This page is too large to preview (2.4 MB). Download it or view the code.");
    expect(html).not.toContain("<iframe");
    expect(mint).not.toHaveBeenCalled();
  });
});

describe("createPreviewTokenController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mirrors the contract numbers: re-mint at 100 s, frame timeout at 15 s", () => {
    expect(REMINT_AFTER_MS).toBe(100_000);
    expect(FRAME_TIMEOUT_MS).toBe(15_000);
  });

  it("the URL is re-minted after 100 s and on Reload", async () => {
    const mint = vi.fn(() => Promise.resolve(minted(URL_A)));
    const { ctrl, last } = controller(mint);

    ctrl.start();
    expect(mint).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ status: "ready", url: URL_A, loaded: false });
    ctrl.frameLoaded(URL_A);

    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS - 1);
    expect(mint).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mint).toHaveBeenCalledTimes(2);

    // Reload mints now and restarts the 100 s timer from its own answer.
    await vi.advanceTimersByTimeAsync(40_000);
    ctrl.reload();
    expect(mint).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    ctrl.frameLoaded(URL_A);
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS - 1);
    expect(mint).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(mint).toHaveBeenCalledTimes(4);

    ctrl.dispose();
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS * 3);
    expect(mint).toHaveBeenCalledTimes(4);
  });

  it("ignores an answer that arrives after dispose", async () => {
    let resolve: (v: { url: string; expiresAt: string }) => void = () => {};
    const mint = vi.fn(() => new Promise<{ url: string; expiresAt: string }>((r) => (resolve = r)));
    const { ctrl, states } = controller(mint);
    ctrl.start();
    const before = states.length;
    ctrl.dispose();
    resolve(minted(URL_A));
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS * 2);
    expect(states).toHaveLength(before);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("only absolute http(s) URLs are used: javascript:, data: and relative URLs show the network state", async () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<p>x</p>",
      "/api/v1/files/preview?t=x",
      "blob:https://x/y",
      "",
    ]) {
      const { ctrl, last } = controller(() => Promise.resolve(minted(bad)));
      ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(last(), bad).toEqual({ status: "error", url: null, loaded: false });
      ctrl.dispose();
    }
  });

  it("a 410 preview_file_changed mint is changed, a 404 is gone, anything else is an error", async () => {
    const cases: Array<[unknown, PreviewState["status"]]> = [
      [new ApiRequestError(410, "preview_file_changed", "changed"), "changed"],
      [new ApiRequestError(404, "not_found", "gone"), "gone"],
      [new ApiRequestError(0, "network", "offline"), "error"],
      [new ApiRequestError(500, "internal", "boom"), "error"],
      [new Error("anything"), "error"],
    ];
    for (const [err, status] of cases) {
      const { ctrl, last } = controller(() => Promise.reject(err));
      ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(last()?.status).toBe(status);
      ctrl.dispose();
    }
  });

  it("a frame that does not load within 15 s shows the network state", async () => {
    const mint = vi.fn(() => Promise.resolve(minted(URL_A)));
    const { ctrl, last } = controller(mint);
    ctrl.start();
    await vi.advanceTimersByTimeAsync(FRAME_TIMEOUT_MS - 1);
    expect(last()?.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(1);
    expect(last()).toEqual({ status: "error", url: null, loaded: false });
    // The failed page waits for Try again: no background mint behind the error.
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS * 2);
    expect(mint).toHaveBeenCalledTimes(1);
    ctrl.reload();
    expect(mint).toHaveBeenCalledTimes(2);
    ctrl.dispose();
  });

  it("a frame that loads in time stays ready", async () => {
    const { ctrl, last } = controller(() => Promise.resolve(minted(URL_A)));
    ctrl.start();
    await vi.advanceTimersByTimeAsync(1000);
    ctrl.frameLoaded(URL_A);
    expect(last()).toEqual({ status: "ready", url: URL_A, loaded: true });
    await vi.advanceTimersByTimeAsync(FRAME_TIMEOUT_MS * 2);
    expect(last()?.status).toBe("ready");
    ctrl.dispose();
  });

  it("a loaded page stays in place across background re-mints; Reload swaps in the new URL", async () => {
    const urls = [URL_A, URL_B, URL_B];
    const mint = vi.fn(() => Promise.resolve(minted(urls.shift() ?? URL_B)));
    const { ctrl, last } = controller(mint);
    ctrl.start();
    await vi.advanceTimersByTimeAsync(0);
    ctrl.frameLoaded(URL_A);
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(last()).toEqual({ status: "ready", url: URL_A, loaded: true });

    ctrl.reload();
    expect(last()).toEqual({ status: "loading", url: null, loaded: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ status: "ready", url: URL_B, loaded: false });
    ctrl.dispose();
  });

  it("a background re-mint that finds the file changed or gone replaces the loaded page", async () => {
    for (const [err, status] of [
      [new ApiRequestError(410, "preview_file_changed", "changed"), "changed"],
      [new ApiRequestError(404, "not_found", "gone"), "gone"],
    ] as const) {
      let calls = 0;
      const { ctrl, last } = controller(() =>
        calls++ === 0 ? Promise.resolve(minted(URL_A)) : Promise.reject(err),
      );
      ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      ctrl.frameLoaded(URL_A);
      await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS);
      expect(last()).toEqual({ status, url: null, loaded: false });
      ctrl.dispose();
    }
  });

  it("a network blip on a background re-mint keeps the loaded page and tries again later", async () => {
    let calls = 0;
    const mint = vi.fn(() =>
      calls++ === 1
        ? Promise.reject(new ApiRequestError(0, "network", "offline"))
        : Promise.resolve(minted(URL_A)),
    );
    const { ctrl, last } = controller(mint);
    ctrl.start();
    await vi.advanceTimersByTimeAsync(0);
    ctrl.frameLoaded(URL_A);
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(last()).toEqual({ status: "ready", url: URL_A, loaded: true });
    await vi.advanceTimersByTimeAsync(REMINT_AFTER_MS);
    expect(mint).toHaveBeenCalledTimes(3);
    ctrl.dispose();
  });

  it("a load event from a replaced frame is ignored", async () => {
    const { ctrl, last } = controller(() => Promise.resolve(minted(URL_B)));
    ctrl.start();
    await vi.advanceTimersByTimeAsync(0);
    ctrl.frameLoaded(URL_A);
    expect(last()).toEqual({ status: "ready", url: URL_B, loaded: false });
    ctrl.dispose();
  });
});
