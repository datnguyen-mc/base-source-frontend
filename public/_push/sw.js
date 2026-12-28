// Shows the notifications the platform sends to this app's users, also while the app is closed
// (`vibex.push` in src/sdk/index.js). Part of the platform: an SDK upgrade replaces this file.
//
// It has a path of its own because a browser keeps one worker per path, and one push key per
// worker: another worker of the app (TalkFlow's, at "/") goes on working next to it. There is no
// `fetch` handler, so the app loads exactly as it does without a worker.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => {
  event.waitUntil(show(read(event.data)));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data?.url));
});

function read(data) {
  try {
    return data?.json() ?? {};
  } catch {
    return { title: data.text() };
  }
}

// Always shows something: browsers take the permission back from a site whose pushes show nothing.
function show({ title, body, url, icon, tag, renotify }) {
  return self.registration.showNotification(title || self.location.hostname, {
    body,
    icon,
    tag,
    // A newer one with the same tag replaces the older one, and is announced again when asked to.
    renotify: Boolean(tag && renotify),
    data: { url },
  });
}

// The app's page `url`, in the window that already shows it or in a new one.
async function open(url) {
  let page = new URL('/', self.location.origin);
  try {
    const wanted = new URL(url || '/', self.location.origin);
    // Only this app: the address may come from something a user typed.
    if (wanted.origin === self.location.origin) page = wanted;
  } catch {
    // not an address: the home page
  }
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const shown = windows.find((client) => client.url === page.href);
  return shown ? shown.focus() : self.clients.openWindow(page.href);
}
