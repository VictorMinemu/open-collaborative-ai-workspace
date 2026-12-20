import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { APIRequestContext, APIResponse, Page } from "@playwright/test";
import {
  type FollowUpDecision,
  type FollowUpTerms,
  FollowUpView,
} from "../../packages/contracts/src/background";
import { Id } from "../../packages/contracts/src/common";

export async function parsed<T>(res: APIResponse, schema: { parse(body: unknown): T }): Promise<T> {
  if (!res.ok()) throw new Error(`Local request refused with HTTP ${res.status()}`);
  return schema.parse(await res.json());
}
export function agreements(api: APIRequestContext, agentId: string) {
  const base = `/api/v1/background/${Id.parse(agentId)}/follow-ups`;
  const path = (id: string) => `/api/v1/follow-ups/${Id.parse(id)}`;
  const read = async (id: string) => parsed(await api.get(path(id)), FollowUpView);
  const create = async (terms: FollowUpTerms) =>
    parsed(await api.post(base, { data: { requestId: randomUUID(), terms } }), FollowUpView);
  const decide = async (row: FollowUpView, action: FollowUpDecision["action"]) =>
    parsed(
      await api.post(`${path(row.id)}/decisions`, {
        data: {
          requestId: randomUUID(),
          expectedVersion: row.version,
          action,
          ...(action === "confirm" ? { actionHash: row.actionHash } : {}),
        },
      }),
      FollowUpView,
    );
  return {
    create,
    read,
    decide,
    start: async (terms: FollowUpTerms) => decide(await create(terms), "confirm"),
  };
}
export function dateAgreement(
  date: string,
  assessment: FollowUpTerms["assessment"] = "deterministic",
): FollowUpTerms {
  return {
    objective:
      assessment === "private" ? "Review the dates for the next delivery" : "Check the delivery date",
    source: { kind: "date", date },
    timeZone: "UTC",
    reviewDays: 365,
    reminderDays: 365,
    criteria: [
      {
        id: randomUUID(),
        label: assessment === "private" ? "The new date needs a decision" : "The delivery date has arrived",
        test: assessment === "private" ? "review" : "date_reached",
      },
    ],
    actions: ["read", "compare", "record", "remind"],
    requiresApproval: ["close", "external_action"],
    assessment,
  };
}

import { filenames, type Screen } from "./background-screens";

export { BACKGROUND_SCREENS, backgroundScreenshots } from "./background-screens";
export function checkCapture(bytes: Buffer) {
  if (
    bytes.length < 1000 ||
    bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    !bytes.readUInt32BE(16) ||
    !bytes.readUInt32BE(20)
  )
    throw new Error("Missing background review image");
}
export async function captureBackground(page: Page, name: Screen, root?: string) {
  const { reviewScreen } = await import("./agent-section");
  const width = page.viewportSize()?.width;
  if (width !== 390 && width !== 1440) throw new Error("Use one of the two background review sizes");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const target = page.locator(root ?? "body");
  // Check text zoom and source order without replacing page content or
  // changing the browser's logical viewport, then restore before capture.
  const layout = await target.evaluateAll((nodes) => {
    const doc = document.documentElement;
    const before = doc.style.fontSize;
    const visible = nodes.filter(
      (n) => n.getClientRects().length && !n.closest('[inert],[aria-hidden="true"]'),
    );
    const positive = visible
      .flatMap((n) => Array.from(n.querySelectorAll<HTMLElement>("[tabindex]")))
      .some((n) => n.tabIndex > 0);
    try {
      doc.style.fontSize = "200%";
      return {
        matched: visible.length,
        positive,
        overflow: doc.scrollWidth - doc.clientWidth,
        motion: matchMedia("(prefers-reduced-motion: reduce)").matches,
      };
    } finally {
      doc.style.fontSize = before;
    }
  });
  if (!layout.matched || layout.positive || layout.overflow > 1 || !layout.motion)
    throw new Error(`Check text zoom and tab order at ${name} (${JSON.stringify(layout)})`);
  await reviewScreen(page, `0732-${name}`, root ? { root, touch: root } : {});
  const dir = process.env.OCW_E2E_SCREENSHOT_DIR;
  if (dir) for (const file of filenames(name, width)) checkCapture(await readFile(join(dir, file)));
}
export async function advanceBackground(api: APIRequestContext, agentId: string, minutes: number) {
  const res = await api.post(`/api/v1/test/background/${Id.parse(agentId)}/advance`, { data: { minutes } });
  if (!res.ok()) throw new Error(`Local clock refused (${res.status()})`);
  const body: unknown = await res.json();
  if (
    !body ||
    typeof body !== "object" ||
    !("at" in body) ||
    typeof body.at !== "string" ||
    !Number.isFinite(Date.parse(body.at))
  )
    throw new Error("Invalid test clock");
  return new Date(body.at);
}
