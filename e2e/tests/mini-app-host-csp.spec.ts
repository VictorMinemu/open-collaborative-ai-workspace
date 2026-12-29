import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { observeMiniAppPolicy } from "../support/mini-app-observer";
import { ADMIN } from "./env";

test("the production host nonces each render and rejects unlisted script and frame origins", async ({
  page,
}) => {
  const violations = await observeMiniAppPolicy(page);
  let hits = 0;
  const probe = createServer((_req, res) => {
    hits++;
    res.end();
  });
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Probe unavailable");
  try {
    const nonces = new Set<string>();
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme === "light" ? "light" : "dark" });
      const response = await page.goto("/login");
      const policy = response?.headers()["content-security-policy"] ?? "";
      const nonce = policy.match(/'nonce-([^']+)'/)?.[1];
      expect(nonce).toBeTruthy();
      nonces.add(nonce ?? "");
      await expect(page.locator("html")).toHaveClass(new RegExp(theme));
      const scripts = await page
        .locator("script:not([src])")
        .evaluateAll((nodes) => nodes.map((s) => (s as HTMLScriptElement).nonce));
      expect(scripts.length).toBeGreaterThan(0);
      expect(scripts.every((value) => value === nonce)).toBe(true);
      expect(await violations()).toEqual([]);
    }
    expect(nonces.size).toBe(2);
    await page.getByLabel("Email").fill(ADMIN.email);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
    await page
      .getByTestId("login-form")
      .getByRole("button", { name: /sign in|log in/i })
      .click();
    await expect(page.getByTestId("app-shell")).toBeVisible();
    await expect(page).toHaveURL(/\/agent(?:\/|$)/);
    expect(await violations()).toEqual([]);
    const dotted = await page.request.get(
      "/agent/00000000-0000-4000-8000-000000000001/files/sandbox/report.pdf",
      {
        headers: {
          "x-nonce": "spoofed",
          "content-security-policy": "script-src *",
          "next-router-prefetch": "1",
        },
      },
    );
    expect(dotted.headers()["content-security-policy"]).toContain("'nonce-");
    expect(dotted.headers()["content-security-policy"]).not.toContain("spoofed");
    await page.evaluate((origin) => {
      const script = document.createElement("script");
      script.src = origin + "/blocked.js";
      const frame = document.createElement("iframe");
      frame.src = origin + "/blocked";
      document.body.append(script, frame);
    }, `http://127.0.0.1:${address.port}`);
    await expect.poll(violations).toEqual(expect.arrayContaining(["frame-src", "script-src-elem"]));
    expect(hits).toBe(0);
    test.info().annotations.push({ type: "mini-app-control", description: "nonce-policy" });
  } finally {
    probe.closeAllConnections();
    probe.close();
  }
});
