import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  SearchCardsResult,
  SearchFilesResult,
  SearchMemoryResult,
  SearchMessagesResult,
  SearchOverview,
} from "../../packages/contracts/src/search";
import { ADMIN } from "../tests/env";
import { type Actor, apiAs, BASE_URL, createChannel, ensureMember } from "./actors";
import { type SeedFile, seedChatAttachment, seedSavedFile } from "./agent-files";
import { screenChecks, startCell } from "./agent-section";
import { addBot } from "./automations";
import { createBoardChannel, createCard } from "./board";
import { freshPersonalBot } from "./bot-tools";
import { freshChannel, postAs } from "./chat";
import type { FakeCellOptions } from "./fake-cell-plugin";
import { captureReview } from "./layout";
import { putMemoryFile } from "./memory";

// Each token has a positive control below. The other-organization fixture belongs to the API integration suite.
export const canary = {
  miaDm: "zqmiadm",
  private: "zqprivado",
  saved: "zqsaved",
  memory: "zqmemmia",
  samDm: "zqsamdm",
} as const;

type Kind = "messages" | "cards" | "files" | "memory" | "people" | "channels" | "ai_chats";
export function searchKindUrl(kind: Kind, q: string) {
  const url = new URL("/search", BASE_URL);
  url.searchParams.set("q", q);
  url.searchParams.set("kind", kind);
  return url.href;
}

export async function openPalette(page: Page) {
  if ((page.viewportSize()?.width ?? 1440) < 768) await page.getByTestId("open-search").click();
  else await page.keyboard.press("ControlOrMeta+K");
  const palette = page.getByTestId("search-palette");
  await expect(palette.getByTestId("search-input")).toBeFocused();
  return palette;
}

export async function openSearchKind(page: Page, kind: Kind, q: string) {
  await page.goto(searchKindUrl(kind, q));
  await expect(page.getByTestId(`search-kind-${kind}`)).toHaveAttribute("aria-checked", "true", {
    timeout: 15_000,
  });
  await expect(page.getByTestId("search-page-input")).toHaveValue(q);
  return page.getByTestId("search-page-hit");
}

/** Capture at the actual viewport width, including a phone viewport in a desktop-project run. */
export async function searchScreen(
  page: Page,
  name: string,
  root: string,
  touch?: Locator | string,
  options: { state?: string; beforeCapture?: () => Promise<void> } = {},
) {
  const width = page.viewportSize()?.width;
  expect([390, 1440]).toContain(width);
  const label = `0728-${name}-${width}`;
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await screenChecks(page, `${label} (${theme})`, { root, touch: touch ?? root });
    // Extra states belong in the test report so they cannot overwrite one of the 104 review captures.
    if (options.state && process.env.OCW_E2E_SCREENSHOT_DIR) {
      await test.info().attach(`${label}-${options.state}-${theme}`, {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  if (options.state) return;
  await options.beforeCapture?.();
  await captureReview(page, label);
}

/** The narrow conversation replaces the wide pane at its breakpoint. Resolve that new node
 * before capture, including when React remounts it during Playwright's stability check. */
export async function revealSearchAnchor(anchor: Locator) {
  await expect(async () => {
    await anchor.scrollIntoViewIfNeeded({ timeout: 2500 });
    await expect(anchor).toBeInViewport({ timeout: 2500 });
  }).toPass({ timeout: 12_000 });
}

export async function bothSearchWidths(page: Page, check: (width: 390 | 1440) => Promise<void>) {
  const initial = page.viewportSize();
  try {
    for (const width of [1440, 390] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await check(width);
    }
  } finally {
    if (initial) await page.setViewportSize(initial);
  }
}

function actor(name: string): Actor {
  const id = name.split(" ")[0]?.toLowerCase();
  return { name, email: `${id}-search-0728@ocw.test`, password: [id, "search", "testing", "0728"].join("-") };
}

export const searchActors = {
  ana: actor("Ana Gil"),
  mia: actor("Mia Ortiz"),
  sam: actor("Sam Vidal"),
  lia: actor("Lia Ruiz"),
};

async function ready(api: APIRequestContext, id: string) {
  await expect
    .poll(
      async () => {
        const response = await api.get("/api/v1/agents");
        expect(response.ok()).toBe(true);
        const { agents } = (await response.json()) as { agents: Array<{ id: string; status: string }> };
        return agents.find((agent) => agent.id === id)?.status;
      },
      { timeout: 30_000, message: "The fake cell acknowledged the new agent" },
    )
    .toBe("ready");
}

/** Dedicated fixture accounts, with Sam as an actual organization admin. Only the owner enables Nova's web tools. */
export async function searchSession(options: Pick<FakeCellOptions, "beforeResearchStep"> = {}) {
  const bootstrap = await apiAs(ADMIN);
  const ids = { ana: "", mia: "", sam: "", lia: "" };
  try {
    for (const key of ["ana", "mia", "sam", "lia"] as const)
      ids[key] = await ensureMember(
        bootstrap,
        searchActors[key],
        key === "sam" ? "admin" : key === "lia" ? "lead" : "standard",
      );
  } finally {
    await bootstrap.dispose();
  }
  const [ana, mia, sam, lia] = await Promise.all([
    apiAs(searchActors.ana),
    apiAs(searchActors.mia),
    apiAs(searchActors.sam),
    apiAs(searchActors.lia),
  ]);
  const cell = await startCell(options);
  const close = async () => {
    await cell.stop();
    await Promise.all([ana, mia, sam, lia].map((api) => api.dispose()));
  };
  try {
    const nova = await freshPersonalBot(searchActors.ana, ids.ana);
    const skip = await ana.post(`/api/v1/agents/${nova.id}/onboarding`, { data: { action: "skip" } });
    expect(skip.ok(), "Open Nova’s normal conversation outside the onboarding interview").toBe(true);
    const rename = await ana.patch(`/api/v1/agents/${nova.id}`, { data: { name: "Nova" } });
    expect(rename.ok(), "Ana names Nova").toBe(true);
    const tools = await ana.patch(`/api/v1/agents/${nova.id}/capabilities`, {
      data: { internet: true, longTasks: true },
    });
    expect(tools.ok(), "Ana enables web access and long tasks for Nova").toBe(true);
    await ready(ana, nova.id);
    return { ana, mia, sam, lia, ids, cell, nova, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export type SearchSession = Awaited<ReturnType<typeof searchSession>>;

const word = () =>
  `zq${randomUUID()
    .replaceAll("-", "")
    .slice(0, 10)
    .replace(/\d/gu, (n) => String.fromCharCode(97 + Number(n)))}`;

async function direct(api: APIRequestContext, id: string) {
  const res = await api.post("/api/v1/dms", { data: { participants: [{ kind: "user", id }] } });
  expect(res.ok(), "Open a private conversation").toBe(true);
  return ((await res.json()) as { id: string }).id;
}

async function personalScope(api: APIRequestContext, agentId: string) {
  const res = await api.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId } });
  expect(res.ok(), "Open personal agent memory").toBe(true);
  return ((await res.json()) as { id: string }).id;
}

function attachment(name: string, text: string): SeedFile {
  return { name: `${name}.txt`, bytes: Buffer.from(text, "utf8"), contentType: "text/plain" };
}

async function searchScout({ sam, ids }: SearchSession, tag: string) {
  const unit = await sam.post("/api/v1/units", {
    data: { name: `Sales ${tag}`, kind: "department", parentId: null },
  });
  expect(unit.ok(), "Create Sales").toBe(true);
  const unitId = ((await unit.json()) as { id: string }).id;
  for (const key of ["ana", "mia", "lia"] as const) {
    const member = await sam.post(`/api/v1/units/${unitId}/members`, {
      data: { userId: ids[key], role: key === "lia" ? "lead" : "member" },
    });
    expect(member.ok(), `Add ${key} to Sales`).toBe(true);
  }
  const res = await sam.post("/api/v1/agents", {
    data: {
      unitId,
      name: `Scout ${tag}`,
      instructions: "Search the workspace.",
      modelProvider: "mock",
      modelId: "mock-1",
    },
  });
  expect(res.ok(), "Create the Sales team agent").toBe(true);
  const scout = (await res.json()) as { id: string; username: string };
  await ready(sam, scout.id);
  return scout;
}

type Probe = {
  reader: APIRequestContext;
  token: string;
  kind: "cards" | "messages" | "files" | "memory";
  id: string;
  source?: "saved" | "attachment";
};

/** Every canary must first resolve to its own seeded record as someone who can read it. */
async function positiveControl({ reader, kind, token, id, source }: Probe, deadline: number) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new Error(`Search indexing deadline reached before the ${kind} control`);
  await expect
    .poll(
      async () => {
        const res = await reader.get(`/api/v1/search/${kind}`, { params: { q: token, limit: 50 } });
        expect(res.ok(), `Positive control for ${kind}`).toBe(true);
        const data: unknown = await res.json();
        switch (kind) {
          case "messages":
            return SearchMessagesResult.parse(data).hits.some(
              (hit) => hit.messageId === id && hit.snippet.includes(token),
            );
          case "cards":
            return SearchCardsResult.parse(data).hits.some(
              (hit) => hit.rootId === id && hit.title.includes(token),
            );
          case "files":
            return SearchFilesResult.parse(data).hits.some(
              (hit) => hit.id === id && hit.source === source && hit.name.includes(token),
            );
          case "memory":
            return SearchMemoryResult.parse(data).hits.some(
              (hit) => hit.scopeId === id && hit.path.includes(token),
            );
        }
      },
      {
        timeout: remaining,
        intervals: [500, 1000, 2000],
        message: `Authorized ${kind} control for ${token}`,
      },
    )
    .toBe(true);
}

/** Creates records through their owners, including the real object-store upload/complete and Saved Files flows. */
export async function seedSearchWorldE2E(session: SearchSession) {
  const { ana, mia, sam, lia, ids, nova } = session;
  const tag = word();
  const query = `supplier ${tag}`;
  const onlyMessage = word();
  const anaOnly = word();
  const ventas = await freshChannel(sam, [ana, mia, lia], "ventas");
  const board = await createBoardChannel(sam, { prefix: "pipeline", members: [ana, mia, lia] });
  const scout = await searchScout(session, tag);
  await addBot(sam, ventas.id, scout.id);
  const scope = await personalScope(ana, nova.id);
  // Leave results in every group after the three Best matches have been removed from their own groups.
  // Keep a short message and a short card competitive with filenames in the deterministic reranker's top three.
  const message = await postAs(ana, ventas.id, `${query} confirmed.`);
  for (const item of ["Invoices", "Agreements", "Deliveries", "Returns"]) {
    await createCard(sam, board.id, {
      title: `${item} · ${query}`,
      description: item === "Deliveries" ? "" : `Check the ${query} records for October.`,
    });
    await putMemoryFile(
      ana,
      scope,
      `vendors/${item.toLowerCase()}-${tag}.md`,
      `# ${item}\n\nReview the ${query} records in October.`,
    );
  }
  for (const name of ["terms", "orders", "budget"])
    await seedChatAttachment(
      ana,
      ventas.id,
      attachment(`supplier-${name}-${tag}`, `October ${query} · ${name}`),
    );
  // The carrier channel must not fuzzy-match the "zqsaved" probe for the unrelated private file.
  const saved = await seedSavedFile(
    sam,
    searchActors.ana,
    attachment(`supplier-contacts-${tag}`, `Personal ${query} contacts`),
    "carrier",
  );
  // No literal "supplier" in this record. The fake embedding vocabulary maps it to "proveedor".
  const meaningFile = await seedChatAttachment(
    ana,
    ventas.id,
    attachment(`proveedor-${tag}`, `proveedor ${tag}`),
  );
  const lone = await postAs(mia, ventas.id, `Reschedule the monthly check-in ${onlyMessage}`);
  const privateWord = await postAs(lia, await direct(lia, ids.ana), `Confidential decision ${anaOnly}`);
  const miaDm = await postAs(mia, await direct(mia, ids.lia), `Private conversation ${canary.miaDm}`);
  const samDm = await postAs(sam, await direct(sam, ids.lia), `Executive conversation ${canary.samDm}`);
  const restricted = await createChannel(sam, `direccion-${tag}`, "private");
  const restrictedBoard = await createBoardChannel(sam, { prefix: "direccion-board", visibility: "private" });
  for (const id of [restricted, restrictedBoard.id]) {
    const added = await sam.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: ids.lia } });
    expect(added.ok(), "Only Sam and Lia are in the private channel").toBe(true);
  }
  const hiddenMessage = await postAs(lia, restricted, `Negotiation notes ${canary.private}`);
  const hiddenCard = await createCard(sam, restrictedBoard.id, {
    title: `Director review ${canary.private}`,
  });
  const hiddenFile = await seedChatAttachment(
    lia,
    restricted,
    attachment(`${canary.private}-notes`, `Strategy ${canary.private}`),
  );
  const hiddenSaved = await seedSavedFile(
    sam,
    searchActors.mia,
    attachment(`${canary.saved}-mia`, `Personal copy ${canary.saved}`),
    "carrier",
  );
  const miaBot = await freshPersonalBot(searchActors.mia, ids.mia);
  const miaScope = await personalScope(mia, miaBot.id);
  await putMemoryFile(mia, miaScope, `${canary.memory}.md`, `# Private memory\n\n${canary.memory}`);
  const controls: Probe[] = [
    { reader: mia, token: canary.miaDm, kind: "messages", id: miaDm.id },
    { reader: sam, token: canary.samDm, kind: "messages", id: samDm.id },
    { reader: lia, token: canary.private, kind: "messages", id: hiddenMessage.id },
    { reader: lia, token: canary.private, kind: "cards", id: hiddenCard.messageId },
    { reader: lia, token: canary.private, kind: "files", id: hiddenFile.attachmentId, source: "attachment" },
    { reader: mia, token: canary.saved, kind: "files", id: hiddenSaved.id, source: "saved" },
    { reader: mia, token: canary.memory, kind: "memory", id: miaScope },
  ];
  expect(new Set(controls.map((p) => p.token))).toEqual(new Set(Object.values(canary)));
  // ADR-0064 allows one minute for discovery, followed by queued extraction. Share
  // the processing allowance across all eight checks, including the last message.
  const deadline = performance.now() + 120_000;
  for (const control of controls) await positiveControl(control, deadline);
  await positiveControl({ reader: ana, token: anaOnly, kind: "messages", id: privateWord.id }, deadline);
  return {
    query,
    onlyMessage,
    anaOnly,
    empty: word(),
    ventas,
    board,
    scope,
    scout,
    message,
    lone,
    saved,
    meaningFile,
  };
}

export type SearchWorldE2E = Awaited<ReturnType<typeof seedSearchWorldE2E>>;

/** Wait for this run's records through the member-facing routes. Global queue progress can belong to someone else. */
export async function waitForMeaningIndexed(ana: APIRequestContext, world: SearchWorldE2E) {
  const params = { q: world.query };
  await expect
    .poll(
      async () => {
        const response = await ana.get("/api/v1/search", { params });
        expect(response.ok(), "Search overview").toBe(true);
        const data = SearchOverview.parse(await response.json());
        return Boolean(
          data.meaning &&
            data.bestMatches?.length &&
            data.cards?.some((c) => c.boardId === world.board.id) &&
            data.files?.length &&
            data.memory?.some((m) => m.scopeId === world.scope) &&
            (data.messages.some((m) => m.messageId === world.message.id) ||
              data.bestMatches.some(
                (match) => match.kind === "message" && match.hit.messageId === world.message.id,
              )),
        );
      },
      {
        timeout: 90_000,
        intervals: [500, 1000, 2500],
        message: "The search index contains all four corpora",
      },
    )
    .toBe(true);
  await expect
    .poll(
      async () => {
        const response = await ana.get("/api/v1/search/files", { params });
        expect(response.ok(), "Search files").toBe(true);
        const data = SearchFilesResult.parse(await response.json());
        return (
          data.meaning &&
          data.hits.some((f) => f.id === world.saved.id && f.source === "saved") &&
          data.hits.some((f) => f.id === world.meaningFile.attachmentId && f.source === "attachment")
        );
      },
      {
        timeout: 90_000,
        intervals: [500, 1000, 2500],
        message: "The saved file and the Spanish synonym are searchable",
      },
    )
    .toBe(true);
}
