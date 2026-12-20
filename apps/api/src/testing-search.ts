import { createHash, randomUUID } from "node:crypto";
import { type ConversationKind, hasDmKey, SEARCH_TOOL_NAMES } from "@ocw/contracts";
import { attachmentKey } from "./modules/artifact";
import { savedKey } from "./modules/files";
import { makePdf } from "./testing-pdf";
import { type SkillsStack, startSkillsStack } from "./testing-skills";

export const SEARCH_CANARIES = {
  miaDm: "zqmiadm",
  private: "zqprivado",
  saved: "zqsaved",
  memory: "zqmemmia",
  otherOrg: "zqleo",
  samDm: "zqsamdm",
} as const;

export type SearchWorld = Awaited<ReturnType<typeof seedSearchWorld>>;

/** Reuse the skills fixture's two organizations, five real login sessions, Sales membership and lead. */
export async function startSearchWorld(
  opts: { index?: boolean; storage?: boolean; env?: Record<string, string> } = {},
) {
  const s = await startSkillsStack({
    storage: opts.storage ?? false,
    env: { OCW_CELL_TOKEN: randomUUID(), ...opts.env },
  });
  try {
    return await seedSearchWorld(s, opts);
  } catch (error) {
    await s.stop();
    throw error;
  }
}

/** Independent source rows. The optional raw index keeps search tests independent of extraction and workers. */
export async function seedSearchWorld(s: SkillsStack, opts: { index?: boolean } = {}) {
  const { su, orgA, orgB, anaId, miaId, liaId, samId, leoId } = s;
  const tokens = SEARCH_CANARIES;
  const nova = randomUUID();
  const scout = randomUUID();
  const miaBot = randomUUID();
  await su.query(
    `insert into app.agents (id,organization_id,name,username,instructions,model_provider,model_id,status,scope,owner_user_id,unit_id)
     values ($1,$4,'Nova','nova','Help','mock','mock-1','ready','personal',$5,null),
            ($2,$4,'Scout','scout','Help','mock','mock-1','ready','team',null,$6),
            ($3,$4,'Mia Helper','mia-helper','Help','mock','mock-1','ready','personal',$7,null)`,
    [nova, scout, miaBot, orgA, anaId, s.sales, miaId],
  );

  async function conversation(
    kind: ConversationKind,
    users: string[],
    name: string | null = null,
    agents: string[] = [],
    visibility = "private",
    board = false,
    org = orgA,
  ) {
    const id = randomUUID();
    const members = [
      ...users.map((id) => ["user", id] as const),
      ...agents.map((id) => ["agent", id] as const),
    ];
    const key = hasDmKey(kind)
      ? members
          .map((m) => m.join(":"))
          .sort()
          .join("|")
      : null;
    await su.query(
      `insert into app.conversations(id,organization_id,kind,name,slug,visibility,created_by,dm_key,layout)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        org,
        kind,
        name,
        kind === "channel" ? name : null,
        visibility,
        users[0],
        key,
        board ? "board" : "text",
      ],
    );
    if (kind === "agent_chat") {
      await su.query(
        `insert into app.agent_chats(conversation_id,organization_id,agent_id,owner_user_id,title,title_source,emoji,origin_kind)
        values ($1,$2,$3,$4,'Nova delivery notes','auto','chat','human')`,
        [id, org, nova, anaId],
      );
    }
    for (const [memberKind, memberId] of members) {
      await su.query(
        `insert into app.conversation_members(conversation_id,organization_id,member_kind,member_id,role)
        values ($1,$2,$3,$4,$5)`,
        [id, org, memberKind, memberId, memberId === users[0] ? "owner" : "member"],
      );
    }
    return id;
  }
  const conv = {
    dm: await conversation("dm", [anaId], null, [nova]),
    agent: await conversation("agent_chat", [anaId], null, [nova]),
    group: await conversation("group", [anaId, miaId], "Sales pair", [scout]),
    miaDm: await conversation("dm", [miaId, liaId]),
    samDm: await conversation("dm", [samId, liaId]),
    direction: await conversation("channel", [liaId, samId], "direccion", [], "private", true),
    general: await conversation("channel", [samId, anaId, miaId, liaId], "general", [scout], "public"),
    ventas: await conversation("channel", [anaId, miaId, liaId], "ventas", [scout]),
    board: await conversation("channel", [anaId, miaId, liaId], "pipeline", [], "public", true),
    ai: await conversation("ai_chat", [anaId, miaId], "Sales analysis", [scout]),
    other: await conversation("channel", [leoId], "other", [], "public", true, orgB),
  };
  await su.query(
    "insert into app.ai_chats(conversation_id,organization_id,owner_user_id) values ($1,$2,$3)",
    [conv.ai, orgA, anaId],
  );
  await su.query(
    `insert into app.ai_chat_grants(organization_id,conversation_id,subject_kind,subject_id,level,granted_by)
    values ($1,$2,'user',$3,'chat',$4)`,
    [orgA, conv.ai, miaId, anaId],
  );

  let seq = 100;
  async function message(conversationId: string, body: string, userId = anaId) {
    const id = randomUUID();
    await su.query(
      `insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body)
      values ($1,$2,$3,$4,'user',$5,$6)`,
      [id, conversationId === conv.other ? orgB : orgA, conversationId, seq++, userId, body],
    );
    return id;
  }
  const salesMessage = await message(conv.ventas, "Quarterly entrega forecast for acme");
  const privateMessage = await message(conv.direction, tokens.private, liaId);
  const otherMessage = await message(conv.other, tokens.otherOrg, leoId);
  await message(conv.miaDm, tokens.miaDm, miaId);
  await message(conv.samDm, tokens.samDm, samId);
  await message(conv.dm, "Quarterly delivery summary for Nova");
  await message(conv.agent, "Quarterly delivery chat notes");
  await message(conv.group, "Planning in a group");
  await message(conv.general, "Welcome everyone");
  await message(conv.ai, "AI analysis of sales");

  async function card(convId: string, root: string, body: string, org = orgA) {
    const col = randomUUID();
    await su.query("insert into app.boards (conversation_id,organization_id,fields) values ($1,$2,$3)", [
      convId,
      org,
      JSON.stringify([{ key: "account", label: "Account", type: "text", required: false }]),
    ]);
    await su.query(
      `insert into app.board_columns (id,conversation_id,organization_id,name,rank,category)
      values ($1,$2,$3,'Inbox','a0','backlog')`,
      [col, convId, org],
    );
    await su.query(
      `insert into app.board_cards (organization_id,conversation_id,message_id,column_id,rank,title,fields)
      values ($1,$2,$3,$4,'a0','Account review',$5)`,
      [org, convId, root, col, { account: body }],
    );
    if (opts.index)
      await su.query(
        `insert into app.search_documents(organization_id,source_kind,card_message_id,conversation_id,source_version,title,body)
      values ($1,'card',$2,$3,1,'Account review',$4)`,
        [org, root, convId, body],
      );
    return root;
  }
  const boardCard = await card(
    conv.board,
    await message(conv.board, "Sales lead"),
    "Quarterly pipeline acme",
  );
  await card(conv.direction, privateMessage, tokens.private);
  await card(conv.other, otherMessage, tokens.otherOrg, orgB);
  async function attachment(convId: string, parent: string, userId: string, body: string, org = orgA) {
    const id = randomUUID();
    const pdf = makePdf([body]);
    await s.stack.built.storage?.put(attachmentKey(org, convId, id, "original"), pdf, "application/pdf");
    await su.query(
      `insert into app.attachments(id,organization_id,conversation_id,message_id,uploader_id,filename,declared_type,content_type,size_bytes,status,sha256)
      values ($1,$2,$3,$4,$5,'report.pdf','application/pdf','application/pdf',$6,'ready',$7)`,
      [id, org, convId, parent, userId, pdf.byteLength, createHash("sha256").update(pdf).digest("hex")],
    );
    if (opts.index)
      await su.query(
        `insert into app.search_documents(organization_id,source_kind,attachment_id,conversation_id,source_version,title,body)
      values ($1,'attachment',$2,$3,1,'report.pdf',$4)`,
        [org, id, convId, body],
      );
    return id;
  }
  const file = await attachment(conv.ventas, salesMessage, anaId, "Quarterly invoices");
  await attachment(conv.direction, privateMessage, liaId, tokens.private);
  await attachment(conv.other, otherMessage, leoId, tokens.otherOrg, orgB);
  async function saved(userId: string, body: string) {
    const id = randomUUID();
    const key = savedKey(orgA, userId, id, 1);
    const bytes = Buffer.from(body);
    await s.stack.built.storage?.put(key, bytes, "text/markdown");
    await su.query(
      `insert into app.saved_files(id,organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256)
      values ($1,$2,$3,'notes.md',$4,$5,'text/markdown',$6)`,
      [id, orgA, userId, key, bytes.byteLength, createHash("sha256").update(bytes).digest("hex")],
    );
    if (opts.index)
      await su.query(
        `insert into app.search_documents(organization_id,source_kind,saved_file_id,owner_user_id,source_version,title,body)
      values ($1,'saved_file',$2,$3,1,'notes.md',$4)`,
        [orgA, id, userId, body],
      );
    return id;
  }
  const anaSaved = await saved(anaId, "Quarterly saved notebook");
  const miaSaved = await saved(miaId, tokens.saved);

  async function scope(org: string, owner: string | null, agent: string | null, unit: string | null = null) {
    const id = randomUUID();
    await su.query(
      `insert into app.memory_scopes(id,organization_id,kind,owner_user_id,personal_owner_user_id,agent_id,unit_id)
      values ($1,$2,$3,$4,$4,$5,$6)`,
      [id, org, owner ? "personal" : unit ? "unit" : "org", owner, agent, unit],
    );
    return id;
  }
  async function memory(scopeId: string, path: string, content: string) {
    const id = randomUUID();
    await su.query(
      `insert into app.memory_files(id,organization_id,scope_id,personal_owner_user_id,path,content,bytes,updated_by_kind)
      select $1,organization_id,id,personal_owner_user_id,$3,$4,octet_length($4::text),'system'
      from app.memory_scopes where id=$2`,
      [id, scopeId, path, content],
    );
    return id;
  }
  const anaScope = await scope(orgA, anaId, nova);
  const miaScope = await scope(orgA, miaId, miaBot);
  const teamScope = await scope(orgA, null, null, s.sales);
  const orgScope = await scope(orgA, null, null);
  const anaMemory = await memory(anaScope, "projections.md", "Quarterly private forecast");
  const miaMemory = await memory(miaScope, "overview.md", tokens.memory);
  const teamMemory = await memory(teamScope, "notes.md", "Shared sales information");
  const hrMemory = await memory(teamScope, "HR/compensation.md", "foldercanary");
  const orgMemory = await memory(orgScope, "welcome.md", "Company welcome guide");
  await memory(await scope(orgB, null, null), "other.md", tokens.otherOrg);
  return {
    ...s,
    conv,
    nova,
    scout,
    message,
    ids: {
      salesMessage,
      privateMessage,
      otherMessage,
      boardCard,
      file,
      anaSaved,
      miaSaved,
      anaScope,
      miaScope,
      teamScope,
      orgScope,
      anaMemory,
      miaMemory,
      teamMemory,
      hrMemory,
      orgMemory,
    },
  };
}

/** A delivered turn, seeded independently of the cell. Production still validates its asker and offered tools. */
export async function searchTurn(
  s: SearchWorld,
  opts: { conversationId?: string; agentId?: string; userId?: string; tools?: readonly string[] } = {},
) {
  const conversationId = opts.conversationId ?? s.conv.dm;
  const agentId = opts.agentId ?? s.nova;
  const userId = opts.userId ?? s.anaId;
  const eventId = randomUUID();
  const messageId = await s.message(conversationId, "Please look that up", userId);
  await s.su.query(
    `insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,tools)
    select $1,organization_id,$2,$3,id,kind,$4,$5 from app.conversations where id=$6`,
    [eventId, agentId, userId, messageId, opts.tools ?? SEARCH_TOOL_NAMES, conversationId],
  );
  return { eventId, agentId };
}

export function searchCall(s: SearchWorld, path: string, body: unknown) {
  return s.ana.request("POST", `/agent-channel/v1${path}`, body, {
    headers: { authorization: `Bearer ${s.stack.env.OCW_CELL_TOKEN}` },
    noCookies: true,
  });
}
