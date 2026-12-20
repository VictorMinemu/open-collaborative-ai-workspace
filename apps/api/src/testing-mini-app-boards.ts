import { randomUUID } from "node:crypto";
import { inspectionBoardExample, sampleVisit } from "@ocw/contracts";
import { createConversationAccess } from "./modules/chat";
import { createPermissionService } from "./modules/organization";
import { ok, type SkillsStack } from "./testing-skills";

export function boardContext(s: SkillsStack) {
  const { core } = s.stack.built;
  return { core, perms: createPermissionService(core), access: createConversationAccess(core) };
}

export async function inspectionBoard(
  s: Pick<SkillsStack, "sam" | "ana" | "anaId" | "miaId" | "sales">,
  shared = true,
) {
  const fields = [
    { key: "site", label: "Site", type: "text", required: true },
    { key: "due", label: "Visit date", type: "date", required: true },
    { key: "report", label: "Pre-report", type: "text", required: false },
    { key: "priority", label: "Priority", type: "number", required: false },
    { key: "status", label: "Status", type: "select", options: ["Scheduled", "Complete"], required: false },
    { key: "private_note", label: "Private note", type: "text", required: false },
  ];
  const template = await ok(
    s.sam.request("POST", "/api/v1/record-templates", {
      name: "Inspections " + randomUUID().slice(-6),
      unitId: s.sales,
      prefix: "VIS",
      namingRule: "{prefix}-{seq:0000} · {field:private_note}",
      fields,
      columns: [
        { name: "Planned", category: "backlog" },
        { name: "Complete", category: "done" },
        { name: "Dropped", category: "cancelled" },
      ],
    }),
  );
  const board = await ok(
    s.sam.request("POST", "/api/v1/channels", {
      name: "visits-" + randomUUID().slice(-6),
      unitId: s.sales,
      templateId: template.id,
      visibility: "private",
      layout: "board",
    }),
  );
  const id = String(board.id);
  for (const userId of shared ? [s.anaId, s.miaId] : [s.anaId]) {
    await ok(s.sam.request("POST", "/api/v1/channels/" + id + "/members", { kind: "user", id: userId }));
  }
  const path = "/api/v1/boards/" + id + "/cards";
  const card = await ok(
    s.ana.request("POST", path, {
      description: "Private description",
      clientMessageId: randomUUID(),
      fields: { ...sampleVisit, private_note: "CANARY-ONLY-IN-CHAT" },
    }),
  );
  const example = inspectionBoardExample(id, String(template.id));
  return {
    id,
    fields,
    path,
    cardId: String(card.messageId),
    version: Number(card.version),
    example,
    collection: example.manifest.collections[0]!,
  };
}
