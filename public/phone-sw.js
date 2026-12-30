// Shows Pásale's alerts on a phone or computer and opens the app when one is
// tapped. The words are here because only the device knows when an alert
// arrived: one that was held up says when the click was.
const LATE_MS = 2 * 60 * 1000;

function clickTime(at) {
  const then = new Date(at);
  const time = then.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (then.toDateString() === new Date().toDateString()) return time;
  return `${time} on ${then.toLocaleDateString("en-US", { weekday: "long" })}`;
}

function words(alert) {
  const tap = alert.computer ? "Click" : "Tap";
  if (alert.type === "test") {
    return ["Pásale test", `Alerts are working on this ${alert.computer ? "computer" : "phone"}.`];
  }
  if (alert.at && Date.now() - alert.at > LATE_MS) {
    return [
      "Oye! Someone wanted to talk.",
      `They clicked at ${clickTime(alert.at)}${alert.where ? `, from ${alert.where}` : ""}.\n${tap} to see if they're still there.`,
    ];
  }
  return ["Oye! Someone wants to talk.", `${alert.where ? `They're on ${alert.where} now.\n` : ""}${tap} to join them.`];
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let alert = {};
  try { alert = event.data.json() || {}; } catch { /* still show something */ }
  const [title, body] = words(alert);
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: "/icons/pasale-alerts-192.png",
    badge: "/icons/pasale-alerts-192.png",
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).pathname === "/phone.html");
      return open ? open.focus() : self.clients.openWindow("/phone.html");
    })
  );
});
