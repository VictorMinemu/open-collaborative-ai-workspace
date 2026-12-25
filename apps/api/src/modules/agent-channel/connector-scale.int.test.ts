import { expect, it } from "vitest";
import { startConnectFixture } from "../../testing-connect";
import { type Json, ok, registerOrgConnector } from "../../testing-connectors";

it("keeps GitHub, Outlook and Plaud available together across the old 1,000-tool boundary", async () => {
  const f = await startConnectFixture();
  try {
    const { ana, novaId, novaDm, s } = f;
    async function connect(name: string, count: number, last: string) {
      const server = await f.registerService(name, { personalAllowed: true });
      const ev = await f.turnOf(ana, novaDm, novaId);
      expect((await ok(f.connect(ev, { service: name }))).card).toBe("sign_in");
      const request = (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
      const url = await f.signInViaCard(ana, request?.card_message_id);
      expect((await f.finishSignIn(ana, url)).status).toBe(302);
      const names = Array.from({ length: count }, (_, i) =>
        i === count - 1 ? last : `GET_ITEM_${String(i).padStart(4, "0")}`,
      );
      await s.su.query("delete from app.mcp_server_tools where server_id=$1", [server.id]);
      await s.su.query(
        `insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only,destructive)
    select $1,$2,n,$3::text||'__'||n,n <> 'OUTLOOK_SEND_EMAIL',false from unnest($4::text[]) as t(n)`,
        [s.orgA, server.id, server.safeName, names],
      );
      return {
        server,
        grants: names.map((n) => ({
          sourceId: server.id,
          sourceKind: "mcp",
          tool: `${server.safeName}__${n}`,
        })),
      };
    }
    const github = await connect("GitHub", 1000, "whoami");
    const outlook = await connect("Outlook", 317, "OUTLOOK_SEND_EMAIL");
    const plaud = await connect("Plaud", 5, "whoami");
    const endpoint = `/api/v1/agents/${novaId}/capabilities`;
    const initial = await ok(ana.request("GET", endpoint));
    const enabled = (view: Json) => view.tools.filter((t: Json) => t.granted).map((t: Json) => t.tool);
    const old = [...github.grants.slice(0, 765), ...outlook.grants.slice(0, 235)];
    const send = outlook.grants.at(-1)!;
    const before = await f.turnOf(ana, novaDm, novaId);
    expect(before.turn.tools).toEqual(
      expect.arrayContaining([send.tool, plaud.grants.at(-1)?.tool, github.grants.at(-1)?.tool]),
    );
    const read = await ok(
      f.cell("/connectors/call", {
        agentId: novaId,
        eventId: before.eventId,
        connector: plaud.server.safeName,
        tool: "whoami",
        arguments: {},
      }),
    );
    expect(read.isError).toBe(false);
    expect(enabled(await ok(ana.request("PATCH", endpoint, { tools: old })))).toHaveLength(1000);
    const saved = await ok(ana.request("PATCH", endpoint, { tools: [...old, send] }));
    expect(enabled(saved)).toHaveLength(1001);
    expect(enabled(initial)).toHaveLength(1322);
    const select = (names: string[]) =>
      ok(
        ana.request("PATCH", endpoint, {
          toolSelection: { sourceKind: "mcp", sourceId: outlook.server.id, names },
        }),
      );
    const all = await select(outlook.grants.map((g) => g.tool));
    expect(enabled(all)).toHaveLength(1082);
    expect(enabled(all)).not.toContain(plaud.grants.at(-1)?.tool);
    expect(enabled(all)).toContain(github.grants[764]?.tool);
    const ev = await f.turnOf(ana, novaDm, novaId, { text: "Check my tools" });
    expect(ev.turn.tools).toContain(send.tool);
    const bind = { agentId: novaId, eventId: ev.eventId, connector: outlook.server.safeName };
    const ghBind = { ...bind, connector: github.server.safeName };
    const page = await ok(f.cell("/connectors/list", ghBind));
    expect(page.nextOffset).toBe(320);
    const second = await ok(f.cell("/connectors/list", { ...ghBind, offset: page.nextOffset }));
    expect(second.connectors[0].tools[0].name).toBe("GET_ITEM_0320");
    const found = await ok(f.cell("/connectors/list", { ...bind, query: "send_email" }));
    expect(found.connectors[0].tools[0].name).toBe("OUTLOOK_SEND_EMAIL");
    await select([]);
    expect(enabled(await ok(ana.request("GET", endpoint)))).toHaveLength(765);
    const refused = await f.cell("/connectors/call", { ...bind, tool: "OUTLOOK_SEND_EMAIL", arguments: {} });
    expect(refused.body?.error.code).toBe("policy_changed");
  } finally {
    await f.stop();
  }
}, 120000);

it("lists more than 32 servers without dropping a later connector or exposing ungranted tools", async () => {
  const f = await startConnectFixture();
  try {
    const { s, ana, novaDm, novaId } = f;
    const grants = [];
    for (let i = 0; i < 34; i++) {
      const server = await registerOrgConnector(s, {
        name: `Service ${String(i).padStart(2, "0")}`,
        personalAllowed: true,
      });
      const name = `lookup_${i}`;
      const tool = `${server.safeName}__${name}`;
      await s.su.query("update app.mcp_servers set status='ready' where id=$1", [server.id]);
      await s.su.query(
        "insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only) values ($1,$2,$3,$4,true)",
        [s.orgA, server.id, name, tool],
      );
      if (i < 33) grants.push({ sourceId: server.id, sourceKind: "mcp", tool });
    }
    await ok(ana.request("PATCH", `/api/v1/agents/${novaId}/capabilities`, { tools: grants }));
    const ev = await f.turnOf(ana, novaDm, novaId);
    const list = (filter: Json = {}) =>
      ok(f.cell("/connectors/list", { agentId: novaId, eventId: ev.eventId, ...filter }));
    const first = await list();
    expect(first.connectors).toHaveLength(32);
    expect(first.nextOffset).toBe(32);
    const last = await list({ offset: first.nextOffset });
    expect(last.connectors.map((c: Json) => c.name)).toEqual(["Service 32"]);
    expect(last.nextOffset).toBeUndefined();
    expect((await list({ query: "lookup_32" })).connectors[0].name).toBe("Service 32");
    expect((await list({ query: "lookup_33" })).connectors).toHaveLength(0);
  } finally {
    await f.stop();
  }
}, 120000);
