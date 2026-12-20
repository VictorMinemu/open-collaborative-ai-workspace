// Dedicated to approval alerts. No fetch handler, page control, action URL or approval authority.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const valid = (id) => typeof id === "string" && uuid.test(id);

// Keep a bounded set of opaque ids across worker restarts so an old waiting push cannot
// reopen a settled request. The waiting message expires at its relay after ten minutes.
async function resolved(id, remember) {
  try {
    const cache = await caches.open("ocw-approval-closed-v1");
    const key = new URL(`/approval-push/${id}`, self.location.origin).href;
    if (remember) {
      await cache.put(key, new Response(String(Date.now())));
      const keys = await cache.keys();
      for (const entry of keys.slice(0, -128)) await cache.delete(entry);
      return true;
    }
    const at = await cache.match(key);
    return !!at && Date.now() - Number(await at.text()) < 3600000;
  } catch {
    return false;
  }
}

async function update(id, waiting) {
  if (!valid(id) || typeof waiting !== "boolean") return;
  if (!waiting) {
    await resolved(id, true);
    const visible = await self.registration.getNotifications({ tag: id });
    for (const notification of visible) notification.close();
    return;
  }
  if (await resolved(id, false)) return;
  if ((await self.registration.getNotifications({ tag: id })).length) return;
  await self.registration.showNotification("Your approval is needed", {
    tag: id,
    data: { noticeId: id },
    renotify: false,
  });
  // A reply may have arrived between the check and the OS showing the alert.
  if (await resolved(id, false)) await update(id, false);
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  event.waitUntil(update(payload?.noticeId, payload?.waiting));
});
self.addEventListener("message", (event) => {
  if (event.data?.type === "approval.closed") event.waitUntil(update(event.data.noticeId, false));
});
self.addEventListener("notificationclick", (event) => {
  const id = event.notification.data?.noticeId;
  event.notification.close();
  if (valid(id)) event.waitUntil(self.clients.openWindow(`/agent/approvals?alert=${id}`));
});
