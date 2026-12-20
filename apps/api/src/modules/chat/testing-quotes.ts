import type { TestClient } from "../../testing";
import { ok, type SandboxStack } from "../../testing-sandbox";
export async function quoteRoom(s: SandboxStack, other = false) {
  const creator = other ? s.eve : s.victor;
  const id = String(
    (
      await ok(
        creator.request("POST", "/api/v1/channels", { name: crypto.randomUUID(), visibility: "private" }),
      )
    ).id,
  );
  const root = `/api/v1/conversations/${id}`;
  const path = `${root}/messages`;
  if (!other)
    await ok(creator.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: s.samId }));
  const post = async (c: TestClient, body: string, fields: Record<string, unknown> = {}) =>
    ok(c.request("POST", path, { body, ...fields }));
  const source = String((await post(creator, "Initial message")).id);
  return {
    id,
    root,
    path,
    post,
    source,
    revoke: () => ok(creator.request("DELETE", `/api/v1/channels/${id}/members/user/${s.samId}`)),
  };
}
