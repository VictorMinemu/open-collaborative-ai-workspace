import { expect, test } from "@playwright/test";
import { AgentChannelMemoryProposeResponse } from "../../packages/contracts/src/agent-channel";
import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import { BASE_URL, openAs } from "../support/actors";
import {
  fileControlSession,
  folderRule,
  memoryIndexPath,
  memoryReadPath,
  memoryResults,
  memoryScopePath,
  readCall,
  readFolder,
  readStoredFile,
  searchCall,
} from "../support/growth-file-controls";
import { growthScreen } from "../support/growth-screens";
import { putMemoryFile } from "../support/memory";
import { growthTeam, received } from "../support/memory-growth";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

const original = "# Team handbook\n\nKeep our Friday handoff short and easy to follow.\n";
const handbook =
  original +
  Array.from(
    { length: 72 },
    (_, i) =>
      `\n## Opening shift ${i + 1}\n\nReview the guest list with the front desk. Note new dietary requests and flag changes for the kitchen.\n`,
  ).join("") +
  "\n## Evening shift\n\nReturn the café keys before leaving.\n";

test("a reader and their agent lose the same person and folder, and a shared split needs one live decision", async ({
  browser,
}) => {
  test.setTimeout(480000);
  const session = await fileControlSession();
  try {
    const { admin, owner, reviewer, outsider, ids, accounts, nova, ask } = session;
    const { unitId, scopeId: team } = await growthTeam(session, "Guest services");
    const { id: scope } = (await (
      await received(
        owner.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: nova.id } }),
        "Open personal memory",
      )
    ).json()) as { id: string };
    const person = `people/${ids.outsider}.md`;
    const legacy = "people/Previous coordinator.md";
    const physical = "people/INDEX.md";
    const secret = "staff/Closing checklist.md";
    const word = "orchardhandoff";
    const label = accounts.outsider.name;
    await putMemoryFile(
      owner,
      scope,
      "MEMORY.md",
      "# Guest services\n\nWe hand over the front desk at noon every Friday.",
    );
    await putMemoryFile(
      owner,
      scope,
      person,
      `# ${label}\n\nCoordinates the ${word} schedule for the front desk.`,
    );
    await putMemoryFile(
      owner,
      scope,
      legacy,
      "# Previous coordinator\n\nConsult the shift book for handoff notes.",
    );
    await putMemoryFile(
      owner,
      scope,
      physical,
      "# Front desk contacts\n\nThe coordinator covers the garden room on Fridays.",
    );
    await putMemoryFile(owner, scope, "people/Training/First day.md", "Bring the shift book.");
    await putMemoryFile(admin, team, "MEMORY.md", original);
    await putMemoryFile(admin, team, secret, "Review the clocktower rota before closing.");
    const card = await readStoredFile(owner, scope, person);
    const manual = await readStoredFile(owner, scope, physical);
    const first = await readStoredFile(owner, team);
    const privateAddress = `/api/v1/memory/files/${card.id}`;
    const root = `${BASE_URL}/memory/${scope}/`;
    const teamFolder = memoryIndexPath(team, "staff/");
    expect((await outsider.get(privateAddress)).status()).toBe(404);
    expect((await reviewer.get(privateAddress)).status()).toBe(404);
    expect((await owner.get(privateAddress)).status()).toBe(200);
    expect((await readFolder(owner, team)).entries).toContainEqual(
      expect.objectContaining({ kind: "folder", label: "staff" }),
    );
    expect((await readFolder(owner, team, "staff/")).entries[0]?.label).toBe("Closing checklist.md");
    expect((await readStoredFile(owner, scope)).references).toContainEqual(
      expect.objectContaining({ kind: "person", personId: ids.outsider, label, path: person }),
    );
    for (const result of await memoryResults(owner, word)) expect(result).toContain(person);
    const { context, page } = await openAs(browser, accounts.owner, "desktop");
    let approvalId = "";
    try {
      await page.goto(`${root}MEMORY.md`);
      const references = page.getByRole("region", { name: "Related files" });
      await expect(references.getByRole("link", { name: new RegExp(label) })).toContainText(person);
      await page.goto(root + physical);
      await expect(page.getByTestId("memory-file")).toContainText("Front desk contacts");
      const indexLink = page.getByRole("link", { name: "Open folder index", exact: true }).last();
      await indexLink.focus();
      await page.keyboard.press("Enter");
      const index = page.getByTestId("memory-folder-index");
      const heading = index.getByRole("heading", { name: "Folder index" });
      await expect(heading).toBeFocused();
      await expect(index.getByText("Read only")).toBeVisible();
      await expect(index.getByRole("link", { name: "INDEX.md", exact: true })).toBeVisible();
      await expect(index.getByRole("link", { name: "Previous coordinator.md" })).toBeVisible();
      await expect(index.getByRole("button", { name: /Edit|Save|Copy|Rename|Propose/ })).toHaveCount(0);
      const contact = index.getByRole("link", { name: new RegExp(label) });
      await expect(contact).toContainText(person);
      await growthScreen(page, "folder-index", {
        root: '[data-testid="memory-folder-index"]',
        anchor: heading,
      });
      await contact.click();
      await expect(page.locator("#memory-file-title")).toBeFocused();
      await expect(page.getByTestId("memory-file")).toContainText(word);
      await page.goBack();
      await expect(contact).toBeVisible();
      await index.getByRole("link", { name: "INDEX.md", exact: true }).click();
      await expect(
        page.getByTestId("memory-file").getByRole("tab", { name: "Edit", exact: true }),
      ).toBeEnabled();
      expect(await readStoredFile(owner, scope, physical)).toEqual(manual);
      const checks = [
        readCall("personal", "MEMORY.md"),
        readCall("personal", physical, true),
        readCall("personal", person),
        readCall(team, secret),
        { tool: "ocw_memory_list", args: { scope: team } },
        searchCall("personal", word),
      ];
      const visible = await ask(page, "Check my front desk notes and our closing checklist.", checks);
      for (const r of visible.memory.slice(0, 3)) expect(JSON.stringify(r.body)).toContain(ids.outsider);
      expect(JSON.stringify(visible.memory[2]?.body)).toContain(word);
      expect(JSON.stringify(visible.memory[3]?.body)).toContain("clocktower");
      expect(JSON.stringify(visible.memory[4]?.body)).toContain(secret);
      expect(visible.search[0]?.body).toMatchObject({
        hits: expect.arrayContaining([expect.objectContaining({ scope, path: person })]),
      });
      await folderRule(admin, unitId, ids.owner, "staff/");
      await received(
        admin.post(`/api/v1/members/${ids.outsider}/deactivate`, { data: {} }),
        "Remove the former contact",
      );
      for (const path of [
        privateAddress,
        `${privateAddress}/revisions`,
        memoryReadPath(scope, person),
        memoryReadPath(team, secret),
        teamFolder,
      ]) {
        expect((await owner.get(path)).status()).toBe(404);
      }
      expect((await reviewer.get(teamFolder)).status()).toBe(200);
      expect((await readStoredFile(reviewer, team, secret)).content).toContain("clocktower");
      const absent = await readFolder(owner, scope, "people/");
      expect(absent.entries.map((e) => e.label).sort()).toEqual([
        "INDEX.md",
        "Previous coordinator.md",
        "Training",
      ]);
      expect(absent.cursor).toBeNull();
      expect((await readFolder(owner, team)).entries.map((e) => e.label)).not.toContain("staff");
      for (const result of [
        JSON.stringify(await readStoredFile(owner, scope)),
        JSON.stringify(absent),
        ...(await memoryResults(owner, word)),
      ]) {
        for (const hidden of [word, card.id, ids.outsider, label]) expect(result).not.toContain(hidden);
      }
      const withdrawn = await ask(page, "Check the same notes again after the team change.", checks);
      expect(withdrawn.memory[2]?.body).toMatchObject({ refused: "not_found" });
      expect(withdrawn.memory[3]?.body).toMatchObject({ refused: "not_found" });
      expect(withdrawn.search[0]?.body).toMatchObject({ hits: [] });
      const remaining = JSON.stringify([
        ...withdrawn.memory.map((r) => r.body),
        ...withdrawn.search.map((r) => r.body),
      ]);
      for (const hidden of [label, word, card.id, ids.outsider, secret, "clocktower"])
        expect(remaining).not.toContain(hidden);
      expect(remaining).toContain("Previous coordinator.md");
      await page.goto(root + person);
      const unavailable = page.getByTestId("memory-file-notfound");
      const alert = unavailable.getByText("This file doesn't exist or you can't open it");
      await expect(alert).toBeVisible();
      for (const hidden of [label, ids.outsider, word, secret])
        expect(await page.getByTestId("memory-shell").innerHTML()).not.toContain(hidden);
      await growthScreen(page, "restricted", { root: '[data-testid="memory-file-notfound"]', anchor: alert });
      await page.goto(root + physical);
      await expect(page.getByTestId("memory-file")).toContainText("Front desk contacts");
      expect(await readStoredFile(owner, scope, legacy)).toMatchObject({ path: legacy });
      const blocked = await ask(page, "Can you change the handbook directly?", [
        {
          tool: "ocw_memory_write",
          args: {
            scope: team,
            path: "MEMORY.md",
            mode: "replace",
            content: handbook,
            expectedVersion: first.version,
          },
        },
      ]);
      expect(blocked.memory[0]?.body).toHaveProperty("refused");
      const proposed = await ask(page, "Please ask the team lead to review both parts of the handbook.", [
        {
          tool: "ocw_memory_propose",
          args: {
            scope: team,
            path: "MEMORY.md",
            op: "replace",
            content: handbook,
            baseVersion: first.version,
            reason: "Keep the opening and closing shifts together for review.",
          },
        },
      ]);
      const result = AgentChannelMemoryProposeResponse.parse(proposed.memory[0]?.body);
      if ("refused" in result) throw Error(`The shared draft was refused (${result.refused})`);
      approvalId = result.approvalId;
      const decision = `/api/v1/approvals/${approvalId}`;
      const detail = ApprovalDetail.parse(
        await (await received(owner.get(decision), "Read pending status")).json(),
      );
      expect(detail.viewerCan).toEqual([]);
      expect(
        (
          await owner.post(`${decision}/decision`, {
            data: { outcome: "approved", actionHash: detail.actionHash },
          })
        ).status(),
      ).toBeGreaterThanOrEqual(400);
      expect(await readStoredFile(owner, team)).toEqual(first);
      expect((await owner.get(memoryIndexPath(team, "topics/"))).status()).toBe(404);
    } finally {
      await context.close();
    }
    const review = await openAs(browser, accounts.reviewer, "desktop");
    try {
      const api = `/api/v1/approvals/${approvalId}`;
      const pending = ApprovalDetail.parse(
        await (await received(reviewer.get(api), "Review the pair")).json(),
      );
      if (pending.view.type !== "memory_proposal") throw Error("Expected one memory approval");
      const proposal = pending.view.proposal;
      expect(proposal.proposed + proposal.spill?.content).toBe(handbook);
      const destination = proposal.spill!.path;
      await review.page.goto(`${BASE_URL}/memory/proposals/${approvalId}`);
      const pane = review.page.getByTestId("proposal-review");
      await expect(pane.getByRole("heading", { name: "MEMORY.md", exact: true, level: 3 })).toBeVisible();
      const second = pane.getByRole("heading", { name: destination, exact: true, level: 3 });
      await expect(second).toBeVisible();
      await growthScreen(review.page, "spill-approval", {
        root: '[data-testid="proposal-review"]',
        anchor: second,
      });
      await pane.getByRole("button", { name: "Approve…" }).click();
      const confirm = review.page.getByRole("dialog", { name: "Approve and apply?" });
      await expect(confirm).toBeVisible();
      expect(await readStoredFile(owner, team)).toEqual(first);
      await confirm.getByRole("button", { name: "Approve and apply", exact: true }).click();
      await expect.poll(async () => (await readStoredFile(owner, team)).version).toBe(first.version + 1);
      const saved = await readStoredFile(owner, team);
      const moved = await readStoredFile(owner, team, destination);
      expect(saved.content + moved.content).toBe(handbook);
      expect(saved.references).toContainEqual(
        expect.objectContaining({ kind: "continuation", path: destination }),
      );
      const replay = await reviewer.post(`${api}/decision`, {
        data: { actionHash: pending.actionHash, outcome: "approved" },
      });
      expect(replay.status()).toBeGreaterThanOrEqual(400);
      expect((await readStoredFile(owner, team)).version).toBe(saved.version);
      expect((await readFolder(owner, team, "topics/")).entries).toHaveLength(1);
      expect((await owner.get(`${memoryScopePath(scope)}/index?folder=people/`)).status()).toBe(200);
    } finally {
      await review.context.close();
    }
  } finally {
    await session.close();
  }
});
