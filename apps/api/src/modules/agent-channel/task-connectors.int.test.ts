import { expect, it } from "vitest";
import { startConnectFixture } from "../../testing-connect";
import { fails, type Json, ok } from "../../testing-connectors";
import { drainTaskJobs, taskEvents } from "../../testing-tasks";
import { currentTurn } from "../bot-capabilities";
import { createPermissionService } from "../organization";

it("a private task keeps the owner's current connector tools across wakes and respects revocation", async () => {
  const f = await startConnectFixture();
  try {
    const { s, ana, novaId: agentId } = f;
    const bind = (ev: Json) => ({ agentId, eventId: ev.eventId });
    async function connect(service: string) {
      const server = await f.registerService(service, { personalAllowed: true });
      const ev = await f.turnOf(ana, f.novaDm, agentId);
      expect((await ok(f.connect(ev, { service }))).card).toBe("sign_in");
      const request = (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
      const url = await f.signInViaCard(ana, request?.card_message_id);
      expect((await f.finishSignIn(ana, url)).status).toBe(302);
      return server.safeName as string;
    }
    const notes = await connect("Meeting Notes");
    const code = await connect("Code Review");
    const chat = (
      await ok(ana.request("POST", `/api/v1/agents/${agentId}/chats`, { body: "Review the week" }))
    ).chat.id;
    const first = await f.turnOf(ana, chat, agentId, { text: "Compare notes with changes" });
    const call = (ev: Json, connector: string) =>
      f.cell("/connectors/call", { ...bind(ev), connector, tool: "whoami", arguments: {} });
    const read = (ev: Json, connector: string) => ok(call(ev, connector));
    expect(first.turn.tools).toEqual(expect.arrayContaining([`${notes}__whoami`, `${code}__whoami`]));
    const { taskId } = await ok(
      f.cell("/tasks/start", { ...bind(first), goal: "Compare meetings and changes" }),
    );
    expect(taskId).toBeTruthy();
    expect((await read(first, notes)).isError).toBe(false);
    expect((await read(first, code)).isError).toBe(false);
    async function next(ev: Json, count: number) {
      expect(
        await ok(
          f.cell("/tasks/continue", { ...bind(ev), progress: "Read a page", nextStep: "Read the next page" }),
        ),
      ).toMatchObject({ ok: true });
      await ok(f.cell(`/turns/${ev.eventId}/done`, { agentId, outcome: "replied" }));
      await drainTaskJobs(s);
      const events = await taskEvents(s, taskId);
      expect(events).toHaveLength(count);
      const wake = events[count - 1] as Json;
      expect(wake.conversation).toMatchObject({ id: chat, kind: "agent_chat" });
      expect(wake.turn.tainted).toBe(true);

      expect(wake.turn.tools.some((name: string) => name.startsWith("ocw_browser_"))).toBe(false);
      return wake;
    }
    // Connecting another service in the DM does not extend the running task.
    const late = await connect("Calendar Events");
    const second = await next(first, 1);
    expect(second.turn.tools).not.toContain(`${late}__whoami`);
    expect(second.turn.toolFlags[`${notes}__create_record`]).toMatchObject({
      approval: "always",
      sideEffecting: true,
    });
    expect(second.turn.tools).toEqual(
      expect.arrayContaining([
        "ocw_connector_list",
        "ocw_connector_call",
        `${notes}__whoami`,
        `${code}__whoami`,
      ]),
    );
    // Even with the exact task id, another organization, a stale event or a
    // background run without control must not inherit the owner's private reads.
    const { core } = s.stack.built;
    const backgroundTools = async (organizationId: string, eventId?: string) => {
      const turn = await core.db.withTenant({ organizationId, userId: f.anaId }, (tx) =>
        currentTurn(
          tx,
          createPermissionService(core),
          {
            agentId,
            humanUserId: f.anaId,
            conversationId: chat,
            conversationKind: "agent_chat",
            unattended: true,
            ...(eventId ? { taskContinuation: { taskId, eventId } } : {}),
          },
          core.env,
        ),
      );
      return turn.tools;
    };
    expect(await backgroundTools(s.orgA, second.eventId)).toContain(`${notes}__whoami`);
    expect(await backgroundTools(s.orgB, second.eventId)).toEqual([]);
    expect(await backgroundTools(s.orgA, first.eventId)).not.toContain(`${notes}__whoami`);
    expect(await backgroundTools(s.orgA)).not.toContain(`${notes}__whoami`);
    const miss = await ok(f.cell("/connectors/list", { ...bind(second), query: "meeting summary" }));
    expect(miss.connectors).toEqual([]);
    expect(miss.searchHints.map((c: Json) => c.connector).sort()).toEqual([notes, code].sort());
    const list = await ok(f.cell("/connectors/list", bind(second)));
    expect(list.searchHints).toBeUndefined();
    const names = list.connectors.map((c: Json) => c.connector);
    expect(names).toEqual(expect.arrayContaining([notes, code]));
    expect(names).not.toContain(late);
    await fails(call(second, late), 409, "not_in_turn");
    expect((await read(second, notes)).isError).toBe(false);
    expect((await read(second, code)).isError).toBe(false);
    await ok(ana.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, { tools: [] }));
    await fails(call(second, notes), 409, "policy_changed");
    const third = await next(second, 2);
    expect(third.turn.tools).not.toContain(`${notes}__whoami`);
    expect(third.turn.tools).not.toContain(`${code}__whoami`);
  } finally {
    await f.stop();
  }
}, 120000);
