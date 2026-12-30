import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { advanceTestClock, backgroundNow } from "./clock";
import { humanPulse } from "./testing-human-pulse";

/** ADR-0198 with nothing of the test in between: the app's own jobs, inbox, clock and small model (the local fake). */
const f = useBackground({ bounded: true });

it("wakes, asks the second look and posts through the app's own jobs", async () => {
  const p = humanPulse(f);
  const wired = p.core.pulse;
  await p.reset();
  p.core.pulse = wired;
  await p.company(true);
  await p.tick();
  const { id } = await p.row();
  const now = () => backgroundNow(p.core, p.actor);
  // The next Monday to Friday at ten, whatever day this runs.
  const at = new Date(now());
  do at.setUTCDate(at.getUTCDate() + 1);
  while ([0, 6].includes(at.getUTCDay()));
  at.setUTCHours(10, 0, 0, 0);
  advanceTestClock(p.core, p.actor, Math.ceil((at.getTime() - now().getTime()) / 60_000));
  const look = async () => {
    await p.core.db.withTenant(p.actor, (tx) =>
      p.core.jobs.sendInTx(tx, "pulse.look", { organizationId: p.s.orgA, pulseId: id }),
    );
    await p.core.jobs.drain("pulse.look");
  };
  await p.rows("update app.pulse_people set state='on',wake_at=$1,news_at=$1", [now()]);
  const thing = await p.stopped("Invoices", now());
  await look();
  const [wake] = await p.wakes();
  expect(wake).toMatchObject({ state: "running", cause: "planned" });
  const [event] = await p.rows(
    "select payload from app.stream_events where stream_id=$1 and payload->>'eventId'=$2",
    [`cell:${p.s.orgA}`, wake?.event_id],
  );
  const ev = event?.payload;
  expect(ev.turn.pulse.facts.unread).toEqual([]);
  await p.report(ev, { message: "Invoices stopped.", about: [{ key: thing.key }] });
  // The report itself queued the look that sends it.
  await p.core.jobs.drain("pulse.look");
  expect(await p.said()).toHaveLength(1);
  expect((await p.wakes())[0]).toMatchObject({ reason: "sent", verdict: "send" });

  // Something new: the small model's word wakes it, or leaves it for the next planned moment.
  advanceTestClock(p.core, p.actor, 10);
  await p.stopped("Reports", now());
  await look();
  expect(await p.wakes()).toHaveLength(1);
  // An answer that is not one of the two words wakes nobody.
  advanceTestClock(p.core, p.actor, 10);
  await p.stopped("Stock [[pulse:garbage]]", now());
  await look();
  expect(await p.wakes()).toHaveLength(1);
  advanceTestClock(p.core, p.actor, 10);
  await p.stopped("Payroll [[pulse:now]]", now());
  await look();
  expect((await p.wakes())[1]).toMatchObject({ state: "running", cause: "news" });
  const asked = f
    .get()
    .fake?.requests()
    .filter((r) => JSON.stringify(r.body).includes("OCW_PULSE_"));
  expect(asked?.length ?? 0).toBeGreaterThan(0);
});
