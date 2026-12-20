import { chromium, expect, test } from "@playwright/test";
import { miniAppTlsEdge, runProductionProbe } from "../support/mini-app-tls";

test("the trusted TLS edge and production loader keep viewer cookies off the API", async () => {
  const info = test.info();
  test.setTimeout(90_000);
  const edge = await miniAppTlsEdge();
  try {
    await runProductionProbe(edge, async () => {
      const api = await edge.get("workspace.test", "/health");
      expect(api.status).toBe(200);
      expect(JSON.parse(api.body).appViewerOrigin).toBe(edge.viewer);
      expect((await edge.get("viewer.test", "/health")).status).toBe(404);
      expect((await edge.get("forms.test", "/health")).status).toBe(404);
      await expect(edge.get("sibling.test", "/health")).rejects.toMatchObject({
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      });
      const browser = await chromium.launch({ args: edge.chromiumArgs });
      try {
        const page = await browser.newPage({
          viewport:
            info.project.name === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        });
        const local = new Set([edge.web, edge.viewer]);
        const outside: string[] = [];
        page.on("request", (req) => {
          if (!local.has(new URL(req.url()).origin)) outside.push(req.resourceType());
        });
        const response = await page.goto(edge.web + "/check");
        expect((await response?.securityDetails())?.protocol).toContain("TLS");
        expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
        await expect(page.frameLocator("iframe").getByText("Viewer ready", { exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.cookie.includes("control=yes"))).toBe(true);
        expect(await page.evaluate(() => document.cookie.includes("broad=yes"))).toBe(false);
        expect(edge.viewerRequests).toEqual([{ cookie: false, authorization: false, referer: false }]);
        expect(outside).toEqual([]);
        test.info().annotations.push({ type: "mini-app-control", description: "peer-trust" });
      } finally {
        await browser.close();
      }
    });
  } finally {
    await edge.close();
  }
});
