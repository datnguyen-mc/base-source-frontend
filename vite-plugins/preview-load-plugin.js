// The preview is Vite's dev server: the browser asks for each module by itself, and only learns from one
// which others to ask for, a round trip per level of imports. What keeps that short:
//   • the page starts with the list of every module it is about to import, and has the browser ask for
//     them all at once (<link rel="modulepreload">);
//   • the browser keeps the libraries. Vite names their content in the URL (?v=), so a kept one is never
//     out of date. Everything else is still sent with the no-store of vite.config.js;
//   • a server that has just started prepares the page before the first visit.
const LIBRARY = /\/deps\/[^?]+\.js\?v=[\w-]+$/;
const MODULE_SCRIPT = /<script\b[^>]*\btype=["']module["'][^>]*>/g;
const LOCAL_SRC = /\bsrc=["'](\/(?!\/)[^"']+)["']/;
// `import "/x"` and `… from "/x"` as Vite writes them, not `import("/x")`: that one is loaded when needed.
const STATIC_IMPORT = /\b(?:import|from)\s*["'](\/[^"']+)["']/g;
// Vite marks what it imports with ?t= (after an update) and ?import (images, JSON…); it knows the module without them.
const moduleUrlOf = (url) => url.replace(/([?&])t=\d{13}(?:&|$)/, '$1').replace(/([?&])import(?:&|$)/, '$1').replace(/[?&]$/, '');
// The longest a page is held back for modules that are not ready yet.
const PREPARE_MS = 1000;

export function previewLoadPlugin() {
  let client;
  const importsByResult = new WeakMap();
  const importsOf = (result) => {
    if (!importsByResult.has(result)) {
      importsByResult.set(result, [...result.code.matchAll(STATIC_IMPORT)].map(([, url]) => url));
    }
    return importsByResult.get(result);
  };

  /** Every module the page's scripts import, as the browser will ask for them. */
  const findModules = async (html) => {
    const found = new Set();
    const visit = async (url) => {
      if (found.has(url)) return;
      found.add(url);
      const moduleUrl = moduleUrlOf(url);
      const known = client.moduleGraph.urlToModuleMap.get(moduleUrl);
      const result = known?.transformResult ?? (await client.transformRequest(moduleUrl).catch(() => null));
      if (!result) return void found.delete(url); // does not compile: the import itself reports it
      // An import of the module is in the graph by now; text that only looks like one is not.
      const imports = importsOf(result).filter((path) => client.moduleGraph.urlToModuleMap.has(moduleUrlOf(path)));
      await Promise.all(imports.map(visit));
    };
    const scripts = (html.match(MODULE_SCRIPT) ?? []).map((tag) => tag.match(LOCAL_SRC)?.[1]).filter(Boolean);
    await Promise.race([Promise.all(scripts.map(visit)), new Promise((resolve) => setTimeout(resolve, PREPARE_MS))]);
    return [...found];
  };

  return {
    name: 'vibex-preview-load',
    apply: 'serve',
    config: () => ({ server: { warmup: { clientFiles: ['./index.html'] } } }),
    configureServer(server) {
      client = server.environments.client;
      server.middlewares.use((req, res, next) => {
        if (!LIBRARY.test(req.url)) return next();
        const { writeHead } = res;
        res.writeHead = (status, ...rest) => {
          // Not on an error: "outdated" answers are given under the same URLs.
          if (status === 200 || status === 304) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.removeHeader('Pragma');
            res.removeHeader('Expires');
          }
          return writeHead.call(res, status, ...rest);
        };
        next();
      });
    },
    transformIndexHtml: {
      order: 'post', // with every script of the page in place
      handler: async (html) => {
        const modules = await findModules(html);
        const libraries = modules.filter((url) => LIBRARY.test(url));
        const sources = modules.filter((url) => !LIBRARY.test(url));
        return [
          { tag: 'script', injectTo: 'head-prepend', children: `(${preload})(${JSON.stringify(sources)}, ${JSON.stringify(libraries)});` },
        ];
      },
    },
  };
}

/** Runs in the page before anything else. Sent as text: it can use nothing from this file. */
function preload(sources, libraries) {
  // Safari hands what one page preloaded to the next one, no-store or not: a reload would show the old
  // code. There (and in every browser on iOS), only what never changes under its URL.
  const keepsPreloads = !navigator.userAgentData && !/Firefox\//.test(navigator.userAgent);
  // Not left in the page: Vite's client takes the first link with a stylesheet's name for that stylesheet.
  const remove = ({ target }) => target.remove();
  for (const href of keepsPreloads ? libraries : [...sources, ...libraries]) {
    const link = document.createElement('link');
    document.head.append(Object.assign(link, { rel: 'modulepreload', href, onload: remove, onerror: remove }));
  }
}
