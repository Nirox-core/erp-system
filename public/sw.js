/* Minimal service worker for Web Push enrollment (Phase 7). */
self.addEventListener("push", (event) => {
  const data = event.data?.json() ?? {};
  const title = typeof data.title === "string" ? data.title : "Alert";
  const body = typeof data.body === "string" ? data.body : "";
  event.waitUntil(self.registration.showNotification(title, { body, data }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  if (typeof url === "string") {
    event.waitUntil(clients.openWindow(url));
  }
});