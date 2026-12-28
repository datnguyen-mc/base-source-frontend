import { readdirSync } from 'node:fs';

// Notifications on iPhone / iPad: Safari gives them only to a site added to the Home Screen, and
// before iOS 26 such a site opens as an app of its own only when a manifest says so. The published
// page links public/_push/manifest.json, unless the app has a manifest itself (only the first link
// of a page counts). It has no name and no icons on purpose: iOS takes the page's title and
// apple-touch-icon, and Chrome does not start offering to install every app.
const MANIFEST_LINK = /<link\b[^>]*\brel=["']?manifest\b/i;
const MANIFEST_FILE = /^manifest\.json$|\.webmanifest$/i;

export function pushPlugin() {
  let publicDir;
  // A manifest that index.html does not link may be linked by the app's code.
  const inPublic = () => {
    try {
      return readdirSync(publicDir).some((name) => MANIFEST_FILE.test(name));
    } catch {
      return false;
    }
  };
  return {
    name: 'vibex-push',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    transformIndexHtml(html) {
      if (MANIFEST_LINK.test(html) || inPublic()) return html;
      return [{ tag: 'link', attrs: { rel: 'manifest', href: '/_push/manifest.json' }, injectTo: 'head' }];
    },
  };
}
