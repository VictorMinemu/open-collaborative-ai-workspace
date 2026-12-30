import { readFileSync } from "node:fs";
import {
  APP_TOOL_LIMITS,
  AppDataCall,
  AppDraft,
  type AppFilter,
  AppsCall,
  type AppToolName,
  type AppToolReply,
  Id,
} from "@ocw/contracts";
import { appShareRequests, apps, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import { HttpError } from "../../lib/errors";
import { type AppActor, type Apps, invalid, type ReviewAsk } from "./context";
import { addRow, queryRows, removeRow, summarize, updateRow } from "./rows";
import { deleteApp, sharesOf, unshareApp } from "./share";
import { fold, proposeShare, type ShareTurn, whom } from "./share-kind";
import {
  appCard,
  archiveApp,
  assertGrain,
  editableApp,
  listApps,
  listVersions,
  type OpenApp,
  openApp,
  restoreVersion,
  saveApp,
  strangers,
  trying,
} from "./store";

/**
 * ADR-0173: what an agent does with mini apps for its person, with that person's rights. Every answer is text for the
 * model. A refusal is a sentence it can act on, and leaves nothing half done.
 */

const file = (name: string) => readFileSync(new URL(`./guide/${name}`, import.meta.url), "utf8");
const GUIDE = `${file("guide.md")}\nCollections and names:\n\n\`\`\`json\n${file("example.json").trim()}\n\`\`\`\n\nPage:\n\n\`\`\`html\n${file("example.html").trim()}\n\`\`\`\n`;

type Answer = { text: string; outside?: boolean };
/** What outside content was read before this call: then nothing other people see changes on the agent's word. */
export type AppToolTurn = {
  tainted: boolean;
  /** The person saw exactly this call and said yes to it, so what was read before no longer stops it. */
  allowed?: boolean;
  /** The most one answer holds, where the way back is narrower than a chat's. */
  answerBytes?: number;
  /** The chat turn a proposal is shown and answered in. Without one nothing is shared. */
  turn?: ShareTurn;
};
export type AppTools = (
  tx: Tx,
  actor: AppActor,
  turn: AppToolTurn,
  tool: AppToolName,
  call: unknown,
) => Promise<AppToolReply>;

/** Characters from `from` on that fit one answer. */
function pieceOf(text: string, from: number, { answerBytes }: AppToolTurn, used = 0) {
  let piece = text.slice(from, from + APP_TOOL_LIMITS.answerChars);
  // Never so little that a page takes hundreds of answers: what describes the app has its own limit.
  const room = answerBytes === undefined ? Infinity : Math.max(4_000, answerBytes - used);
  for (let size = Buffer.byteLength(piece); size > room; size = Buffer.byteLength(piece))
    piece = piece.slice(0, Math.min(piece.length - 1, Math.floor((piece.length * room) / size)));
  // Not half a character, which is no valid text.
  return /[\uD800-\uDBFF]$/.test(piece) ? piece.slice(0, -1) : piece;
}

const link = (name: string, id: string) => `[${name.replace(/[[\]\\]/g, "\\$&")}](/mini-apps/${id})`;

function parsed<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const read = schema.safeParse(input);
  if (read.success) return read.data;
  throw invalid(
    read.error.issues.slice(0, 12).map((i) => {
      const at = i.path.join(".");
      return at ? `${at}: ${i.message}` : i.message;
    }),
  );
}

export function createAppTools(ctx: Apps, review: ReviewAsk): AppTools {
  /** After outside content the agent keeps working in what only its person uses. */
  async function mayChange(tx: Tx, actor: AppActor, turn: AppToolTurn, appId: string) {
    if (!turn.tainted || turn.allowed) return;
    const { reach } = await appCard(tx, actor, appId);
    // An app somebody is deciding whether to open to others is not private any more: they decide on what they see now.
    const [asked] = await tx
      .select({ id: appShareRequests.id })
      .from(appShareRequests)
      .where(and(eq(appShareRequests.appId, appId), isNull(appShareRequests.closedAt)))
      .limit(1);
    if (reach !== "private" || asked)
      throw new HttpError(
        403,
        "outside_content",
        "This chat turn read outside content, so an app other people use, or may be given soon, is not changed now. Tell the person what you would change and do it when they answer.",
      );
  }
  const clean = (turn: AppToolTurn) => {
    if (turn.tainted && !turn.allowed)
      throw new HttpError(
        403,
        "outside_content",
        "Not after reading outside content in the same turn. Do it when the person asks for it in their next message.",
      );
  };

  async function read(
    tx: Tx,
    actor: AppActor,
    turn: AppToolTurn,
    appId: string,
    from: number,
  ): Promise<Answer> {
    const open = await editableApp(tx, appId);
    const { app, version } = open;
    const card = await appCard(tx, actor, appId);
    const { page, data } = await strangers(tx, appId, actor.userId);
    const reported = Array.isArray(app.problems) ? app.problems.length : 0;
    const about = {
      ...card,
      ...(open.role === "owner"
        ? {
            sharedWith: (await sharesOf(tx, ctx, actor, appId)).shares.map(({ name, role, waiting }) => ({
              name,
              role,
              ...(waiting ? { waitingForAnAdministrator: true } : {}),
            })),
          }
        : {}),
      version: version.number,
      versionId: version.id,
      // Their text may repeat what others wrote, so then it is asked for on its own and this app can still be changed.
      problemsWhileRunning:
        data && !page && reported ? `${reported} reported. Read them with action: problems` : app.problems,
      collections: open.collections,
      services: open.services.map(({ key, serverId, tools }) => ({ key, service: serverId, tools })),
    };
    const head = from === 0 ? JSON.stringify(about) : "";
    const piece = pieceOf(version.source, from, turn, Buffer.byteLength(head) + 200);
    const to = from + piece.length;
    return {
      text: [
        ...(head ? [head] : []),
        `Page, characters ${from} to ${to} of ${version.source.length}${to < version.source.length ? `. Read on with from: ${to}` : ""}:`,
        piece,
      ].join("\n"),
      outside: page,
    };
  }

  /** The current page with exact pieces replaced. */
  function edited(source: string, edits: readonly { find: string; replace: string }[]) {
    let html = source;
    const problems: string[] = [];
    edits.forEach(({ find, replace }, i) => {
      const at = html.indexOf(find);
      if (at < 0) problems.push(`Edit ${i + 1}: the text to find is not in the page.`);
      else if (html.indexOf(find, at + 1) >= 0)
        problems.push(`Edit ${i + 1}: the text to find is there more than once. Include more around it.`);
      else html = html.slice(0, at) + replace + html.slice(at + find.length);
    });
    if (problems.length) throw invalid([...problems, "Nothing was changed. Read the app again."]);
    return html;
  }

  async function change(tx: Tx, actor: AppActor, call: Extract<AppsCall, { action: "change" }>) {
    const { app, version, collections } = await editableApp(tx, call.appId);
    if (call.html && call.edits) throw invalid(["Send html or edits, not both."]);
    if (call.html && !call.baseVersionId)
      throw invalid(["Read the app first and send its versionId as baseVersionId with a whole new page."]);
    const draft = parsed(AppDraft, {
      name: call.name ?? app.name,
      icon: call.icon ?? app.icon,
      description: call.description ?? app.description,
      collections: call.collections ?? collections,
      ...(call.services ? { services: call.services } : {}),
      html: call.html ?? (call.edits ? edited(version.source, call.edits) : version.source),
      note: call.note,
    });
    return saveApp(tx, ctx, actor, {
      appId: call.appId,
      ...(call.baseVersionId ? { baseVersionId: call.baseVersionId } : {}),
      draft,
    });
  }

  async function manage(tx: Tx, actor: AppActor, turn: AppToolTurn, call: AppsCall): Promise<Answer> {
    switch (call.action) {
      case "guide":
        return { text: GUIDE };
      case "list": {
        const found = await listApps(tx, actor, call.deleted);
        const own = new Set(
          (
            await tx
              .select({ id: apps.id })
              .from(apps)
              .where(and(eq(apps.ownerId, actor.userId), eq(apps.outsideSource, false)))
          ).map((a) => a.id),
        );
        const list = found.slice(0, 200).map((a) => ({
          id: a.id,
          name: a.name,
          icon: a.icon,
          // What somebody else wrote about their app is read with the app, as outside content.
          ...(own.has(a.id) ? { description: a.description } : {}),
          owner: a.owner?.id === actor.userId ? "the person" : a.owner?.name,
          role: a.role,
          reach: a.reach,
          rows: a.rows,
          updatedAt: a.updatedAt,
          ...(a.deletedAt ? { deletedAt: a.deletedAt } : {}),
        }));
        return {
          text: found.length
            ? `${found.length} apps${found.length > list.length ? ", the latest 200 shown" : ""}: ${JSON.stringify(list)}`
            : call.deleted
              ? "No deleted apps."
              : "No apps yet.",
        };
      }
      case "services":
        if (!ctx.services) throw new Error("the services of apps are not wired");
        return { text: await ctx.services.describe(tx, actor, call) };
      case "read":
        return read(tx, actor, turn, call.appId, call.from);
      case "create":
      case "change": {
        if (call.action === "change") await mayChange(tx, actor, turn, call.appId);
        const { action: _, ...draft } = call;
        const saved =
          call.action === "change"
            ? await change(tx, actor, call)
            : await saveApp(tx, ctx, actor, { draft: draft as AppDraft });
        const card = await appCard(tx, actor, saved.appId);
        return {
          text: `Saved as version ${saved.number} (appId ${saved.appId}, versionId ${saved.versionId}). ${
            card.reach === "private" ? "Only the person sees it." : "Everyone it is shared with has it now."
          } Give them this link: ${link(card.name, saved.appId)}`,
        };
      }
      case "versions": {
        const versions = await listVersions(tx, call.appId);
        return {
          text: JSON.stringify(
            versions.slice(0, 50).map(({ author, ...v }) => ({
              ...v,
              by: author?.id === actor.userId ? "the person" : author?.name,
            })),
          ),
          outside: (await strangers(tx, call.appId, actor.userId)).page,
        };
      }
      case "problems": {
        const { app } = await editableApp(tx, call.appId);
        return {
          text: JSON.stringify(app.problems),
          outside: (await strangers(tx, call.appId, actor.userId)).data,
        };
      }
      case "restore": {
        await mayChange(tx, actor, turn, call.appId);
        const back = await restoreVersion(tx, ctx, actor, call.appId, call.versionId);
        return { text: `Done. The app is now version ${back.number} and keeps all its data.` };
      }
      case "share": {
        if (!turn.turn || !actor.agentId)
          throw invalid(["Not from here. The person shares it in Tandem, on the app's own page."]);
        const to = await whom(tx, actor, call.with);
        const { agentId } = actor;
        const done = await proposeShare(tx, ctx, { ...actor, agentId }, turn.turn, call.appId, to, call.role);
        return {
          text: {
            already: `${to.name} already has it.`,
            shared: `Shared with ${to.name}. It is in their Mini apps now.`,
            waiting:
              "Asked. One administrator of the company has to approve it, and then everybody has it. Tell the person.",
            asked:
              "Nobody has it yet. The person decides on the card in this chat. Say so in one short sentence.",
          }[done],
        };
      }
      case "unshare": {
        clean(turn);
        const { shares } = await sharesOf(tx, ctx, actor, call.appId);
        const wanted = fold(call.with);
        const found = shares.filter(
          (s) => s.id === call.with || s.kind === wanted || fold(s.name) === wanted,
        );
        const [from] = found;
        if (!from || found.some((s) => s.id !== from.id))
          throw invalid([
            `Say exactly who. It is shared with: ${shares.map((s) => `${s.name}${s.id ? ` (${s.id})` : ""}`).join("; ") || "nobody"}.`,
          ]);
        await unshareApp(
          tx,
          ctx,
          actor,
          call.appId,
          from.kind === "company"
            ? { kind: "company" }
            : { kind: from.kind as "person" | "team", id: from.id! },
        );
        return { text: `${from.name} does not have it any more.` };
      }
      case "review": {
        const { agentId } = actor;
        if (!turn.turn || !agentId)
          throw invalid([
            "Not from here. The person asks their own agent in Chats, or sets it up on the app's own page.",
          ]);
        clean(turn);
        return { text: await review(tx, { ...actor, agentId }, turn.turn, call) };
      }
      case "delete":
      case "undelete": {
        clean(turn);
        const deleting = call.action === "delete";
        if (deleting) await deleteApp(tx, ctx, actor, call.appId);
        else await archiveApp(tx, ctx, actor, call.appId, false);
        return {
          text: deleting
            ? "Deleted. The person can bring it back with its data for 30 days."
            : "The app is back with its data.",
        };
      }
    }
  }

  const filters = (where: Extract<AppDataCall, { action: "query" }>["where"]): AppFilter[] =>
    Array.isArray(where)
      ? where
      : Object.entries(where).map(([field, value]) =>
          value === null
            ? { field, op: "empty" }
            : Array.isArray(value)
              ? { field, op: "in", value }
              : { field, op: "eq", value },
        );

  async function query(
    tx: Tx,
    actor: AppActor,
    turn: AppToolTurn,
    open: OpenApp,
    call: Extract<AppDataCall, { action: "query" }>,
  ): Promise<Answer> {
    const q = {
      collection: call.collection,
      where: filters(call.where),
      search: call.search,
      sort: call.sort.map((s) => ({
        field: s.replace(/^-/, ""),
        dir: s.startsWith("-") ? ("desc" as const) : ("asc" as const),
      })),
      limit: call.limit,
      offset: call.offset,
    };
    const page = await queryRows(tx, open, actor.userId, q);
    const people = JSON.stringify(Object.fromEntries(page.people.map((p) => [p.id, p.name])));
    const files = page.files.length
      ? JSON.stringify(Object.fromEntries(page.files.map((f) => [f.id, `${f.name} (${f.type})`])))
      : "";
    const most = turn.answerBytes
      ? turn.answerBytes - 200 - Buffer.byteLength(people) - Buffer.byteLength(files)
      : APP_TOOL_LIMITS.answerChars;
    const lines: string[] = [];
    let size = 0;
    for (const { values, createdAt, updatedAt, canChange, ...row } of page.rows) {
      const line = JSON.stringify({ ...row, createdAt, updatedAt, canChange, values });
      const length = turn.answerBytes ? Buffer.byteLength(line) + 1 : line.length;
      if (lines.length && size + length > most) break;
      size += length;
      lines.push(line);
    }
    const next = call.offset + lines.length;
    return {
      text: [
        `${lines.length} of ${page.total} rows of ${call.collection}${next < page.total && lines.length ? `. More with offset: ${next}` : ""}.`,
        `People: ${people}`,
        ...(files ? [`Files: ${files}`] : []),
        ...lines,
      ].join("\n"),
      outside: (await strangers(tx, call.appId, actor.userId)).data,
    };
  }

  async function data(tx: Tx, actor: AppActor, turn: AppToolTurn, call: AppDataCall): Promise<Answer> {
    const open = await openApp(tx, call.appId);
    if (call.action === "query") return query(tx, actor, turn, open, call);
    if (call.action === "summary") {
      const { action: _, appId: __, where, ...rest } = call;
      const q = { ...rest, where: filters(where) };
      return {
        text: JSON.stringify((await summarize(tx, open, q)).groups),
        outside: (await strangers(tx, call.appId, actor.userId)).data,
      };
    }
    await mayChange(tx, actor, turn, call.appId);
    if (actor.outside && !open.app.outsideData)
      await tx.update(apps).set({ outsideData: true }).where(eq(apps.id, call.appId));
    const done: { id: string; version: number }[] = [];
    // One after another: they share a transaction, and all of them count or none does.
    if (call.action === "add")
      for (const values of call.rows)
        done.push(await addRow(tx, ctx, actor, open, { collection: call.collection, values }));
    else if (call.action === "update")
      for (const { id, ...input } of call.rows) done.push(await updateRow(tx, ctx, actor, open, id, input));
    else
      for (const { id, version } of call.rows) done.push(await removeRow(tx, ctx, actor, open, id, version));
    return {
      text: `${{ add: "Added", update: "Changed", remove: "Deleted" }[call.action]} ${done.length}: ${JSON.stringify(done.map(({ id, version }) => ({ id, version })))}`,
    };
  }

  return async (tx, person, turn, tool, input) => {
    const actor = { ...person, outside: turn.tainted };
    try {
      const { text, outside = false } = await trying(tx, async (sp) => {
        await assertGrain(sp, ctx, actor);
        return tool === "ocw_apps"
          ? manage(sp, actor, turn, parsed(AppsCall, input))
          : data(sp, actor, turn, parsed(AppDataCall, input));
      });
      return { ok: true, code: null, text, outside };
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
      // What is wrong with a call names fields and choices, which may be somebody else's words. The rest are our sentences.
      const { success, data: appId } = Id.safeParse((input as { appId?: unknown } | null)?.appId);
      const outside =
        error.statusCode === 422 &&
        success &&
        (await openApp(tx, appId).then(
          async () => (await strangers(tx, appId, actor.userId)).data,
          () => false,
        ));
      return { ok: false, code: error.code.slice(0, 64), text: error.message, outside };
    }
  };
}
