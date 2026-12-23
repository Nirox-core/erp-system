/* Minimal service worker for Web Push enrollment (Phase 7).
 * Handles `push` and `notificationclick` only: no `fetch` handler, no caches, so authenticated
 * traffic is never intercepted or stored. */
self.addEventListener("push", (event) => {
  const data = event.data?.json() ?? {};
  const title = typeof data.title === "string" ? data.title : "Alert";
  const body = typeof data.body === "string" ? data.body : "";
  event.waitUntil(self.registration.showNotification(title, { body, data }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  // Same-origin targets only (relative, or absolute on this origin).
  if (typeof url !== "string") return;
  const target = new URL(url, self.location.origin);
  if (target.origin === self.location.origin) event.waitUntil(clients.openWindow(target.href));
});
