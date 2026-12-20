import { expect, it } from "vitest";
import { delivery, mailAccount, mailRoutes, mailStack, reserveMail } from "../../testing-signin-mail";
import { confirmedVault } from "../../testing-vault";

const setup = mailStack();
it("requires one signed, fresh delivery in the requester's approved personal mailbox", async () => {
  const f = setup(),
    account = await mailAccount(f);
  const held = await reserveMail(f, account);
  try {
    await f.gm.sendMail(delivery(held.correlation));
    const results = await Promise.all([held.verify(), held.verify()]);
    expect(results.filter((r) => r.status === 200).map((r) => r.body)).toEqual([{ status: "ready" }]);
    const history = (
      await f.s.su.query(
        "select result from app.key_use_events where vault_item_id=$1 order by created_at,id",
        [account.keyId],
      )
    ).rows;
    expect(history.map((r) => r.result).sort()).toEqual(["claimed", "consumed", "granted"]);
    expect((await f.s.alex.request("POST", mailRoutes.verify, held.input)).status).toBe(403);
  } finally {
    held.socket.close();
  }
});
it("fails closed for wrong sender, untrusted signature, stale, duplicate, forwarded and unrelated delivery", async () => {
  const f = setup();
  const account = await mailAccount(f);
  for (const reason of ["sender", "signer", "delay", "duplicate", "forward", "recipient"]) {
    const held = await reserveMail(f, account);
    try {
      const event = delivery(held.correlation, {
        ...(reason === "sender" ? { from: "unrelated@signin.ocw.test" } : {}),
        ...(reason === "delay" ? { at: Date.now() - 120000 } : {}),
        ...(reason === "recipient" ? { to: "other@signin.ocw.test" } : {}),
        wrongSigner: reason === "signer",
        forward: reason === "forward",
      });
      await f.gm.sendMail(event);
      if (reason === "duplicate") await f.gm.sendMail(event);
      expect((await held.verify()).body).toEqual({ status: "manual" });
      expect((await held.verify()).status).toBeGreaterThanOrEqual(400);
    } finally {
      held.socket.close();
    }
  }
});
it("does not restore a consent after the selected key grant is withdrawn and re-enabled", async () => {
  const f = setup(),
    account = await mailAccount(f);
  const held = await reserveMail(f, account);
  try {
    await f.gm.sendMail(delivery(held.correlation));
    for (const agentIds of [[], [f.s.scoutId]])
      expect(
        (
          await confirmedVault(
            f.s.sam,
            "another-long-password",
            "PUT",
            `/api/v1/keychain/${account.keyId}/agents`,
            { agentIds },
          )
        ).status,
      ).toBe(200);
    expect((await held.verify()).status).toBeGreaterThanOrEqual(400);
    expect(
      (await f.s.su.query("select id from app.key_use_events where vault_item_id=$1", [account.keyId]))
        .rowCount,
    ).toBe(0);
  } finally {
    held.socket.close();
  }
});
