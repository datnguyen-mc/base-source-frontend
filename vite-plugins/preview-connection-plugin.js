// Vite's client reloads the page whenever its connection to the dev server is lost, even for a second
// and even when nothing changed: a laptop that slept, a phone that switched apps, a proxy restarting.
// Here the page keeps running and the connection is made again behind it. Vite's client only hears of
// the loss, and reloads as it always did, when the page was still starting or is out of date: the code
// changed meanwhile or the server was restarted.
//
// The server numbers what it tells its pages, so a page knows whether it missed anything. Neither can it
// while it loads: Vite's client would go on with the old code of a file that changed at that moment.
const STATE_EVENT = 'vibex:state';

export function previewConnectionPlugin() {
  // Goes up with everything the server tells its pages (updates, reloads, errors), which carries it.
  // It starts from the clock, so no two runs of the server share a value.
  let rev = Date.now();
  const told = []; // the latest of it

  return {
    name: 'vibex-preview-connection',
    apply: 'serve',
    configureServer(server) {
      const { hot } = server.environments.client;
      const { send } = hot;
      hot.send = (payload, ...rest) => {
        if (!payload?.type || payload.type === 'custom') return send.call(hot, payload, ...rest);
        const message = { ...payload, rev: ++rev };
        // Not errors: Vite itself keeps those for the page that comes next.
        if (payload.type !== 'error') told.push(message);
        if (told.length > 500) told.shift();
        return send.call(hot, message, ...rest);
      };
      hot.on(STATE_EVENT, (since, client) => {
        client.send(STATE_EVENT, { rev, missed: told.filter((message) => message.rev > since) });
      });
    },
    transformIndexHtml: () => [
      { tag: 'script', injectTo: 'head-prepend', children: `(${keepConnected})(${JSON.stringify(STATE_EVENT)}, ${rev});` },
    ],
  };
}

/** Runs in the page before Vite's client, which opens its socket through it. Sent as text: it can use nothing from this file. */
function keepConnected(STATE_EVENT, PAGE_REV) {
  const NativeWebSocket = window.WebSocket;
  const RETRY_MS = 1000; // as Vite's client does
  const CONNECT_MS = 8000;
  const ANSWER_MS = 4000;
  const START_S = 10;

  let hmrSocket = null;
  let retryNow = () => {};

  // Someone is looking at the page again, or the network is back.
  const onReturn = () => {
    if (document.hidden) return;
    retryNow();
    hmrSocket?.check();
  };
  document.addEventListener('visibilitychange', onReturn);
  document.addEventListener('resume', onReturn);
  window.addEventListener('online', onReturn);

  // Until it has its files and the first answers of its API, a page has nothing to keep, and what it was
  // waiting for may be lost with the connection: a white page, or an app that could not sign its user in.
  // Only the seconds it runs count: a phone stops a page that is off screen.
  let isStarted = false;
  window.addEventListener('load', async () => {
    for (let i = 0; i < START_S; i++) await new Promise((resolve) => setTimeout(resolve, 1000));
    isStarted = true;
  });
  // A script or a stylesheet that did not arrive only comes with a new load.
  let missesFile = false;
  window.addEventListener(
    'error',
    ({ target }) => {
      missesFile ||= !!target.matches?.('script[type="module"], link[rel="stylesheet"][href^="/"]');
    },
    true,
  );

  const hasRun = new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve));

  // Every second while the page is on screen, and at once when it returns.
  const nextTry = () =>
    new Promise((resolve) => {
      retryNow = resolve;
      setTimeout(() => document.hidden || resolve(), RETRY_MS);
    });

  // → the socket once it is open, null if it does not open.
  const open = (url, protocol) =>
    new Promise((resolve) => {
      const ws = new NativeWebSocket(url, protocol);
      const timer = setTimeout(() => {
        ws.close();
        resolve(null);
      }, CONNECT_MS);
      const settle = (result) => {
        clearTimeout(timer);
        resolve(result);
      };
      ws.addEventListener('open', () => settle(ws));
      ws.addEventListener('close', () => settle(null));
    });

  // → the server's { rev, missed: what it told its pages after rev `since` }, null if no answer comes.
  const askState = (ws, since) =>
    new Promise((resolve) => {
      const settle = (state) => {
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        resolve(state);
      };
      const onMessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.event === STATE_EVENT) settle(message.data);
      };
      const timer = setTimeout(settle, ANSWER_MS, null);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', () => settle(null));
      ws.send(JSON.stringify({ type: 'custom', event: STATE_EVENT, data: since }));
    });

  /** What Vite's client gets for a WebSocket: it stays open while the real one is replaced. */
  class HmrSocket extends EventTarget {
    OPEN = NativeWebSocket.OPEN;
    ws = null;
    rev = null; // the last one this page was told; null until the socket opens, and once closed
    unanswered = []; // what the server has to know, until it says something new

    constructor(url, protocol) {
      super();
      this.url = url;
      this.protocol = protocol;
      const ws = new NativeWebSocket(url, protocol);
      this.use(ws);
      ws.addEventListener('open', async () => {
        this.rev = PAGE_REV;
        this.dispatchEvent(new Event('open'));
        // Code that changed while the page was loading: it may have got the old one, and Vite's client drops
        // the update of a module that has not run yet. Now they all have.
        await hasRun;
        let state = null;
        while (!state && ws.readyState === this.OPEN) state = await askState(ws, PAGE_REV);
        if (!state) return;
        state.missed.forEach((message) => this.hear(JSON.stringify(message)));
        this.rev = state.rev;
      });
    }

    get readyState() {
      return this.ws?.readyState ?? NativeWebSocket.CONNECTING;
    }

    send(data) {
      // "This module cannot take the update, reload what imports it": lost with the connection, the new
      // code would not show. The rest (pings, the page's console) is not worth keeping.
      if (data.includes('vite:invalidate')) this.unanswered.push(data);
      if (this.readyState === this.OPEN) this.ws.send(data);
    }

    close() {
      this.rev = null;
      this.ws?.close();
    }

    hear(data) {
      const { event, rev } = JSON.parse(data);
      if (event === STATE_EVENT) return;
      if (rev) {
        this.rev = rev;
        this.unanswered = [];
      }
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    use(ws) {
      this.ws = ws;
      ws.addEventListener('message', ({ data }) => this.hear(data));
      ws.addEventListener('close', () => this.lose(ws));
    }

    // A connection the network dropped without telling still looks open.
    async check() {
      const { ws } = this;
      if (!this.rev || ws?.readyState !== this.OPEN || (await askState(ws, this.rev))) return;
      ws.close();
      this.lose(ws);
    }

    async lose(ws) {
      if (ws !== this.ws) return; // replaced already
      this.ws = null;
      if (await this.reconnect(isStarted && !missesFile)) return;
      // So that the editor covers the page until it is back. iframe-messaging.js says it too, but what a page
      // posts while it is being replaced arrives without a `source`, and the editor cannot place it.
      if (this.rev) window.parent.postMessage({ type: 'sandbox:unloading' }, '*');
      this.dispatchEvent(new CloseEvent('close'));
    }

    /** → false when the page has to be loaded again: the server is there for it. */
    async reconnect(canStay) {
      let refusals = 0;
      while (this.rev) {
        // `vite-ping` is let in whoever asks, so it tells a server that is down from one that refuses this page.
        const isUp = await open(this.url, 'vite-ping');
        if (isUp && !canStay) return false;
        const ws = isUp && (await open(this.url, this.protocol));
        const state = ws && (await askState(ws, this.rev));
        if (state?.rev === this.rev) {
          this.use(ws);
          this.unanswered.forEach((data) => ws.send(data));
          return true;
        }
        ws?.close();
        if (state) return false; // the code changed meanwhile
        // Refused: the server was restarted, and no longer knows this page's token. It has to do so twice,
        // as a network that is just coming back can fail one connection and let the next through.
        refusals = isUp && !ws ? refusals + 1 : 0;
        if (refusals === 2) return false;
        if (!refusals) await nextTry();
      }
      return false;
    }
  }

  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target, args, newTarget) {
      if (args[1] !== 'vite-hmr') return Reflect.construct(target, args, newTarget);
      hmrSocket = new HmrSocket(...args);
      return hmrSocket;
    },
  });

  // The editor asks whether the app is still there: the browser may have ended its process.
  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent || data?.type !== 'sandbox:ping') return;
    source.postMessage({ type: 'sandbox:pong' }, '*');
    onReturn();
  });
}
