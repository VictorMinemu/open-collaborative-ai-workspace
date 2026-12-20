import { expect, type Page, type Request, test } from "@playwright/test";
import { inspectionExample } from "../../packages/contracts/src/mini-app-examples";
import { MINI_APP_VIEWER_PATH } from "../../packages/contracts/src/mini-app-origin";
import { BASE_URL } from "../support/actors";
import { openPanel, proposeNote, saveNote } from "../support/mini-app-captures";
import { isolationListener, observeMiniAppPolicy } from "../support/mini-app-observer";
import { showChart } from "../support/mini-app-replies";
import { publishFor, startAppWorkspace } from "../support/mini-apps";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function observeHandshake(page: Page) {
  await page.addInitScript(() => {
    const counts = { bound: 0, other: 0 };
    Object.defineProperty(window, "miniAppHandshakes", { value: counts });
    window.addEventListener("message", (event) => {
      if (event.data?.kind !== "hello") return;
      const frame = document.querySelector<HTMLIFrameElement>('iframe[title^="Mini app · "]');
      if (
        frame &&
        frame.contentWindow === event.source &&
        event.origin === "null" &&
        event.ports.length === 1 &&
        event.data.abi === 1
      )
        counts.bound++;
      else counts.other++;
    });
  });
  return () =>
    page.evaluate(
      () => (window as Window & { miniAppHandshakes?: { bound: number; other: number } }).miniAppHandshakes,
    );
}

test("binds a single opaque viewer per live panel while an HTML file stays independent", async ({
  browser,
}, info) => {
  test.setTimeout(155_000);
  const w = await startAppWorkspace(browser, info.project.name);
  const listener = await isolationListener();
  try {
    expect(await listener.check()).toEqual({ reachable: true, unexpected: 0 });
    const app = await publishFor(w, inspectionExample);
    const agent = await w.agent();
    const file = await w.owner.context.newPage();
    const observedFile = await observeHandshake(file);
    const chart = await showChart(file, agent);
    const { owner, reader } = w;
    const page = owner.page;
    const viewer = process.env.OCW_APP_VIEWER_ORIGIN + MINI_APP_VIEWER_PATH;
    const parent = await observeMiniAppPolicy(page);
    const consent = await observeHandshake(page);
    const peer = await observeHandshake(reader.page);
    const served = page.waitForResponse((r) => r.url() === viewer);
    const attempted = new Set<Request>();
    let changes = 0,
      otherTraffic = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/rpc") && r.method() === "POST" && r.postDataJSON()?.call?.op === "ocw.db.create")
        changes++;
      if (new URL(r.url()).origin === listener.origin) attempted.add(r);
    });
    // A request event includes loads rejected locally by the response CSP.
    // Every observed attempt must fail, and the independent listener must stay untouched.
    page.on("requestfailed", (r) => attempted.delete(r));
    page.on("response", (r) => {
      if (new URL(r.url()).origin === listener.origin) otherTraffic++;
    });
    const first = await openPanel(owner, app);
    const second = await openPanel(reader, app);
    const response = await served;
    const outgoing = await response.request().allHeaders();
    expect(!!(outgoing.cookie || outgoing.authorization || outgoing.referer)).toBe(false);
    const headers = response.headers();
    expect(
      [headers.location, headers["set-cookie"], headers["access-control-allow-origin"]].every((h) => !h),
    ).toBe(true);
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    const directives = headers["content-security-policy"]?.split("; ") ?? [];
    for (const denied of [
      "default-src",
      "connect-src",
      "form-action",
      "img-src",
      "worker-src",
      "frame-src",
      "object-src",
      "base-uri",
    ])
      expect(directives.includes(denied + " 'none'")).toBe(true);
    expect(directives.includes("sandbox allow-scripts")).toBe(true);
    expect(directives.some((d) => d.startsWith("script-src 'sha256-") && !d.includes("unsafe"))).toBe(true);
    expect(directives.some((d) => d.startsWith("frame-ancestors " + BASE_URL))).toBe(true);
    await expect(first.holder).toHaveAttribute("credentialless", "");
    expect(await first.holder.evaluate((el) => (el as HTMLIFrameElement).contentDocument === null)).toBe(
      true,
    );
    await expect.poll(consent).toEqual({ bound: 1, other: 0 });
    await expect.poll(peer).toEqual({ bound: 1, other: 0 });
    expect(await observedFile()).toEqual({ bound: 0, other: 0 });
    expect(await parent()).toEqual([]);
    const boundary = await first.frame.locator("body").evaluate((el) => ({
      opaque: window.origin === "null",
      native: "ocwDesktop" in window,
      appAuth: el.hasAttribute("data-token") || el.hasAttribute("data-user"),
      persistent: (() => {
        try {
          return "serviceWorker" in navigator && !!navigator.serviceWorker?.controller;
        } catch (error) {
          if (error instanceof DOMException && error.name === "SecurityError") return false;
          throw error;
        }
      })(),
    }));
    expect(boundary).toEqual({ opaque: true, native: false, appAuth: false, persistent: false });
    // The approved UI can render inputs while the browser's response policy
    // prevents independent resource loads and network access from that viewer.
    const blocked = await first.frame.locator("body").evaluate(async (el, origin) => {
      const notices = new Set<string>();
      const event = (e: SecurityPolicyViolationEvent) => notices.add(e.effectiveDirective);
      document.addEventListener("securitypolicyviolation", event);
      const image = document.createElement("img");
      const loaded = new Promise<boolean>((resolve) => {
        image.onload = () => resolve(true);
        image.onerror = () => resolve(false);
      });
      image.src = origin + "/image";
      el.append(image);
      const fetched = await fetch(origin + "/network", { credentials: "omit", mode: "no-cors" }).then(
        () => true,
        () => false,
      );
      const rendered = await loaded;
      image.remove();
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.removeEventListener("securitypolicyviolation", event);
      return {
        rendered,
        fetched,
        blockedImages: notices.has("img-src"),
        blockedNetwork: notices.has("connect-src"),
      };
    }, listener.origin);
    expect(blocked).toEqual({ rendered: false, fetched: false, blockedImages: true, blockedNetwork: true });
    await expect.poll(() => attempted.size).toBe(0);
    expect(otherTraffic).toBe(0);
    expect(await listener.check()).toEqual({ reachable: true, unexpected: 0 });
    const canceled = await proposeNote(first.frame, page, "Wait for confirmation");
    expect(changes).toBe(0);
    await expect(canceled.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(canceled).toHaveCount(0);
    await expect(first.holder).toHaveCount(1);
    expect(changes).toBe(0);
    await saveNote(second.frame, reader.page, "Confirm the inspection by phone");
    await expect(first.frame.getByText("Confirm the inspection by phone", { exact: true })).toBeVisible();
    await expect(chart.contentFrame().locator("#status")).toHaveText("Chart ready");
    await expect(chart.contentFrame().locator("body")).not.toContainText("Confirm the inspection by phone");
    expect(await consent()).toEqual({ bound: 1, other: 0 });
    expect(changes).toBe(0);
    const old = page.frames().find((f) => f.url().split("#")[0] === viewer);
    await page.getByRole("button", { name: "Return to workspace" }).click();
    await expect(first.holder).toHaveCount(0);
    expect(old?.isDetached()).toBe(true);
    await expect(second.holder).toHaveCount(1);
    await expect(chart).toHaveCount(1);
    expect(await listener.check()).toEqual({ reachable: true, unexpected: 0 });
    test.info().annotations.push({ type: "mini-app-control", description: "listener-and-policy" });
  } finally {
    await listener.close();
    await w.close();
  }
});
