import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { APP_LIMITS, INSTALLED_WORKSPACE_ORIGIN, workspaceViewerKey } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { fails, type Json, ok, type SkillsStack, startSkillsStack } from "../../testing-skills";
import { appFileKey } from "./files";
import { createAppSweeper } from "./sweeper";

/** Photos and files in the rows of a mini app (ADR-0173, plan 36-02), on real PostgreSQL and object storage. */

let s: SkillsStack;
let app: string;
let photo: Buffer;
beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  photo = await sharp({ create: { width: 1200, height: 800, channels: 3, background: "#3a7" } })
    .jpeg()
    .toBuffer();
  const field = (key: string, type: string) => ({ key, label: key, type });
  const made = await ok(
    s.ana.request("POST", "/api/v1/apps", {
      name: "Inspections",
      html: "<h1>Hi</h1>",
      collections: [
        {
          key: "visits",
          label: "Visits",
          changes: "author",
          fields: [field("title", "text"), field("photos", "files")],
        },
        {
          key: "reviews",
          label: "Reviews",
          sees: "author",
          changes: "author",
          fields: [field("photos", "files")],
        },
      ],
    }),
  );
  app = made.appId;
  await ok(
    s.ana.request("POST", at("/shares"), {
      shares: [
        { kind: "person", id: s.miaId, role: "use" },
        { kind: "person", id: s.liaId, role: "view" },
      ],
    }),
  );
}, 240_000);
afterAll(async () => {
  await s?.stop();
});

const at = (rest: string) => `/api/v1/apps/${app}${rest}`;
const send = async (
  as: TestClient,
  bytes: Uint8Array,
  name = "front.jpg",
  headers: Record<string, string> = {},
) => {
  const res = await fetch(`${s.stack.baseUrl}${at("/files")}?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: {
      cookie: [...as.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      origin: s.stack.env.OCW_PUBLIC_WEB_URL,
      "content-type": "application/octet-stream",
      ...headers,
    },
    body: Buffer.from(bytes),
  });
  return { status: res.status, body: (await res.json()) as Json };
};
const upload = async (as: TestClient, bytes: Uint8Array = photo, name?: string) =>
  (await ok(send(as, bytes, name))).id as string;
const add = (as: TestClient, photos: string[], collection = "visits") =>
  as.request("POST", at("/rows"), { collection, values: { photos } });
const update = (as: TestClient, row: Json, photos: string[]) =>
  as.request("PATCH", at(`/rows/${row.id}`), { version: row.version, values: { photos } });
const picture = (as: TestClient, id: string, size = "thumb") =>
  as.request("GET", at(`/files/${id}/picture?size=${size}`));

describe("files of a row", () => {
  it("shows a photo to whoever reads its row, and to nobody else", async () => {
    const answer = await ok(send(s.mia, photo, "../front.jpg"));
    expect(answer).toMatchObject({ type: "image/jpeg", size: photo.length, image: true, width: 1200 });
    expect(answer.name).not.toContain("/");
    const id = answer.id as string;
    // Hers alone until a row names it.
    await ok(picture(s.mia, id));
    await fails(picture(s.ana, id), 404);

    const { row, files } = await ok(add(s.mia, [id]));
    expect(row.values.photos).toEqual([id]);
    expect(files).toEqual([expect.objectContaining({ id, image: true })]);
    const page = await ok(s.lia.request("POST", at("/query"), { collection: "visits" }));
    expect(page.files.map((f: Json) => f.id)).toContain(id);
    const small = await ok(picture(s.lia, id));
    expect((await sharp(Buffer.from(small.data, "base64")).metadata()).width).toBe(720);
    await fails(picture(s.sam, id), 404);
    await fails(picture(s.leo, id), 404);

    const original = await fetch(`${s.stack.baseUrl}${at(`/files/${id}/download`)}`, {
      headers: { cookie: [...s.lia.cookies].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    expect(original.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(original.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await original.arrayBuffer()).equals(photo)).toBe(true);
  });

  it("takes a photo from the installed app, as nobody but who has it open", async () => {
    const as = async (who: TestClient) => {
      const me = await ok(who.request("GET", "/api/v1/me"));
      return {
        origin: INSTALLED_WORKSPACE_ORIGIN,
        "x-ocw-client": "desktop",
        "x-ocw-workspace": "installed",
        "x-ocw-viewer": workspaceViewerKey({
          userId: me.user.id,
          organizationId: me.organization.id,
          sessionId: me.sessionId,
        }),
      };
    };
    const mia = await as(s.mia);
    expect(await ok(send(s.mia, photo, "desk.jpg", mia))).toMatchObject({ image: true, size: photo.length });
    await fails(send(s.mia, photo, "desk.jpg", await as(s.ana)), 403, "invalid_origin");
    await fails(send(s.mia, photo, "desk.jpg", { ...mia, "content-type": "image/jpeg" }), 415);
    await fails(send(s.mia, Buffer.alloc(APP_LIMITS.fileBytes + 1), "big.jpg", mia), 403, "invalid_origin");
    await fails(send(s.mia, Buffer.alloc(0), "none.jpg", mia), 403, "invalid_origin");
  });

  it("keeps the files of a private row private", async () => {
    const id = await upload(s.mia);
    await ok(add(s.mia, [id], "reviews"));
    await ok(picture(s.mia, id));
    await fails(picture(s.ana, id), 404);
  });

  it("takes a file only from who added it, and only for one row", async () => {
    const id = await upload(s.mia);
    await fails(add(s.ana, [id]), 422, "app_file_gone");
    await ok(add(s.mia, [id]));
    await fails(add(s.mia, [id]), 422, "app_file_gone");
    await fails(add(s.mia, ["00000000-0000-7000-8000-000000000000"]), 422, "app_file_gone");
    await fails(send(s.lia, photo), 403, "app_read_only");
    await fails(send(s.leo, photo), 404);
  });

  it("lets go of what a row drops, and gives it back on a second thought", async () => {
    const [a, b] = [await upload(s.mia), await upload(s.mia)];
    const { row } = await ok(add(s.mia, [a, b]));
    const { row: less } = await ok(update(s.mia, row, [b]));
    await fails(picture(s.ana, a), 404);
    await ok(picture(s.ana, b));
    await ok(update(s.mia, less, [a, b]));
    await ok(picture(s.ana, a));
  });

  it("never trusts what a file says it is", async () => {
    const page = await ok(send(s.mia, Buffer.from("<script>alert(1)</script>"), "photo.png"));
    expect(page).toMatchObject({ type: "application/octet-stream", image: false });
    const broken = await ok(send(s.mia, Buffer.concat([photo.subarray(0, 200), randomBytes(50)]), "x.jpg"));
    expect(broken).toMatchObject({ image: false });
  });

  it("gives back the place of a file that did not arrive", async () => {
    const taken = async () =>
      (
        await s.su.query(
          "select (select file_bytes::int from app.app_usage where app_id=$1) as bytes, count(*)::int as files from app.app_files where app_id=$1",
          [app],
        )
      ).rows[0] as Json;
    const before = await taken();
    const cookie = [...s.mia.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const cut = request(`${s.stack.baseUrl}${at("/files")}?name=cut.jpg`, {
      method: "POST",
      headers: {
        cookie,
        origin: s.stack.env.OCW_PUBLIC_WEB_URL,
        "content-type": "application/octet-stream",
        "content-length": 1_000_000,
      },
    });
    cut.on("error", () => {});
    cut.write(photo.subarray(0, 100));
    await expect.poll(taken, { timeout: 10_000 }).toMatchObject({ files: before.files + 1 });
    cut.destroy();
    await expect.poll(taken, { timeout: 10_000 }).toEqual(before);

    const ready = await upload(s.mia);
    const drop = (userId: string) =>
      s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
        tx.execute(sql`select app.drop_app_upload(${ready}::uuid)`),
      );
    await drop(s.anaId);
    await drop(s.miaId);
    // Nobody drops a file that did arrive.
    expect(await taken()).toMatchObject({ files: before.files + 1 });
  });

  it("holds the app's limit of files", async () => {
    await s.su.query("update app.app_usage set file_bytes=2147483648-10 where app_id=$1", [app]);
    try {
      await fails(send(s.mia, photo), 409, "app_limit");
    } finally {
      await s.su.query(
        "update app.app_usage u set file_bytes=(select coalesce(sum(size),0) from app.app_files f where f.app_id=u.app_id) where app_id=$1",
        [app],
      );
    }
  });
});

describe("the sweeper", () => {
  const sweep = () => {
    const { core, storage } = s.stack.built;
    return createAppSweeper({ core, storage }).runOnce();
  };
  const stored = async (id: string) =>
    (await s.stack.built.storage!.head(
      appFileKey({ organizationId: s.orgA, appId: app, id }, "original"),
    )) !== null;
  const count = async (table: string, id: string) =>
    (await s.su.query(`select 1 from app.${table} where id=$1`, [id])).rowCount;

  it("removes a file no row named for a day, and old deleted rows with their files", async () => {
    const loose = await upload(s.mia);
    const fresh = await upload(s.mia);
    const kept = await upload(s.mia);
    const { row } = await ok(add(s.mia, [kept]));
    const reads = () => s.mia.request("GET", at(`/files/${kept}/picture`));
    await ok(reads());
    await ok(s.mia.request("POST", at(`/rows/${row.id}/remove`), { version: 1 }));
    await fails(reads(), 404);
    // The database keeps this date itself.
    await s.su.query("alter table app.app_files disable trigger made_app_guard");
    await s.su.query("update app.app_files set loose_at=now()-interval '25 hours' where id=$1", [loose]);
    await s.su.query("alter table app.app_files enable trigger made_app_guard");
    await sweep();
    expect([await stored(loose), await stored(fresh), await stored(kept)]).toEqual([false, true, true]);
    expect(await count("app_files", loose)).toBe(0);

    await s.su.query("alter table app.app_rows disable trigger user");
    await s.su.query("update app.app_rows set deleted_at=now()-interval '32 days' where id=$1", [row.id]);
    await s.su.query("alter table app.app_rows enable trigger user");
    await fails(s.mia.request("POST", at(`/rows/${row.id}/restore`), { version: 2 }), 404);
    await sweep();
    expect(await stored(kept)).toBe(false);
    expect(await count("app_rows", row.id)).toBe(0);
  });

  it("removes a deleted app after its 30 days, with everything it held", async () => {
    const { appId } = await ok(
      s.ana.request("POST", "/api/v1/apps", { name: "Old", html: "<p>x</p>", collections: [] }),
    );
    await ok(s.ana.request("POST", `/api/v1/apps/${appId}/delete`, {}));
    await s.su.query("update app.apps set archived_at=now()-interval '32 days' where id=$1", [appId]);
    await fails(s.ana.request("POST", `/api/v1/apps/${appId}/undelete`, {}), 404);
    await sweep();
    expect(await count("apps", appId)).toBe(0);
  });
});
