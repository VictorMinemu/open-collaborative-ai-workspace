import { expect, test } from "@playwright/test";
import { appThemes, captureApp, openPanel, saveNote } from "../support/mini-app-captures";
import { appClient } from "../support/mini-app-client";
import { holdBoardPage, noAppResidue, refusedAfterReconnect } from "../support/mini-app-revocation";
import { apiBody, publishFor, requestAs, startInspectionExample } from "../support/mini-apps";

for (const theme of appThemes)
  test(
    "retires delayed board projections and former replay cursors in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(145_000);
      const w = await startInspectionExample(browser, info.project.name, theme);
      const { reader, owner, admin, marker } = w;
      try {
        const details = await publishFor(w, w.source);
        const author = await openPanel(owner, details);
        const peer = await openPanel(reader, details);
        const previous = await appClient(reader, details.summary.scope);
        await expect(peer.frame.getByText("South workshop")).toBeVisible();
        await expect(peer.frame.locator("body")).not.toContainText(marker);
        const held = await holdBoardPage(reader.page, marker, "East warehouse");
        try {
          await peer.frame.getByLabel("Month").fill("2026-12");
          await held.ready();
          await apiBody(admin, "DELETE", w.members + "/user/" + reader.userId);
          await expect(peer.holder).toHaveCount(0);
          await expect(
            reader.page.getByText("This app is unavailable.", { exact: true }).first(),
          ).toBeVisible();
          await noAppResidue(reader.page, [marker, "East warehouse", "South workshop"]);
          await captureApp(reader.page, "board-revoked", theme);
        } finally {
          await held.deliver();
        }
        await expect(peer.holder).toHaveCount(0);
        const denied = await previous.send({ op: "ocw.db.query", alias: "visits", query: {} });
        expect([404, 409]).toContain(denied.status());
        expect(/East warehouse|South workshop|private_note|version|count/.test(await denied.text())).toBe(
          false,
        );
        expect((await requestAs(reader, "GET", w.cards + "/" + w.ids[0])).status()).toBe(404);
        await saveNote(author.frame, owner.page, "Check the gate code before travel");
        await expect(author.frame.getByText("East warehouse")).toBeVisible();
        await noAppResidue(reader.page, [marker, "East warehouse", "Check the gate code before travel"]);
        await apiBody(admin, "POST", w.members, { kind: "user", id: reader.userId });
        await refusedAfterReconnect(reader.page, peer.mountId, 0);
        const again = await openPanel(reader, details);
        expect(again.mountId).not.toBe(peer.mountId);
        await expect(again.frame.getByText("East warehouse")).toBeVisible();
        await expect(
          again.frame.getByText("Check the gate code before travel", { exact: true }).first(),
        ).toBeVisible();
        await expect(again.frame.locator("body")).not.toContainText(marker);
        test.info().annotations.push({ type: "mini-app-control", description: "revoked-replay" });
      } finally {
        await w.close();
      }
    },
  );
