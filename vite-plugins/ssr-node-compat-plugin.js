import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// SSR build only. server-bundle-plugin.js bundles every package, and some package code cannot be
// bundled: native addons, binary or broken files, imports of what is not installed, files that do
// not compile. Instead of failing the build, those are left out and throw MODULE_NOT_FOUND when
// they run, as on a server without them. The app's own code must still build.
const NOT_FOUND = '\0vibex-not-found:';
const JS_KINDS = new Set(['import-statement', 'dynamic-import', 'require-call']);
const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/i;
const STYLE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/i;
const ANSI = /\x1b\[[0-9;]*m/g;
const MAX_REBUILDS = 10;
const utf8 = new TextDecoder('utf-8', { fatal: true });
// Shared across plugin instances: buildApp may run on another one than the build.
const state = (globalThis[Symbol.for('vibex.ssr-node-compat')] ??= { broken: new Map(), shims: new Map() });

const inDeps = (file) => file.includes('/node_modules/');
const inPackages = (file) => file.slice(file.lastIndexOf('/node_modules/') + '/node_modules/'.length);
const packageOf = (file) => inPackages(file).match(/^(?:@[^/]+\/)?[^/]+/)[0];
const isBare = (source) => /^(?:@[\w.-]+\/)?[\w.-]+(?:\/|$)/.test(source) && !/^[a-z][\w+.-]*:/i.test(source);
const isInstalled = (source, importer) => {
  const name = source.match(/^(?:@[^/]+\/)?[^/]+/)[0];
  for (let dir = path.dirname(importer); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
};
const isBinary = (file) => {
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.includes(0)) return true;
    utf8.decode(bytes);
    return false;
  } catch {
    return false;
  }
};
const isBadJson = (file) => {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return false;
  } catch (e) {
    return e instanceof SyntaxError;
  }
};

// Package files a failed build points at; null if any error is in the app's own code.
function culpritsOf(err, root) {
  const errors = Array.isArray(err?.errors) && err.errors.length ? err.errors : [err];
  const stub = new Map();
  const shim = [];
  const at = (file) => (file && !file.startsWith('\0') ? path.resolve(root, file.split('?')[0]) : null);
  for (const e of errors) {
    const message = String(e?.message ?? '').replace(ANSI, '');
    const reason = `${e?.code ?? 'error'}: ${message.replace(/^\[[^\]]+\]\s*/, '').split('\n')[0]}`.slice(0, 160);
    const file = at(e?.id || e?.loc?.file || message.match(/╭─\[\s*([^\]]+?):\d+:\d+\s*\]/)?.[1]);
    if (file && inDeps(file) && fs.existsSync(file)) {
      stub.set(file, reason);
      continue;
    }
    const exporter = at(e?.exporter);
    const name = e?.code === 'MISSING_EXPORT' && message.match(/"([^"]+)" is not exported by/)?.[1];
    if (name && exporter && inDeps(exporter) && fs.existsSync(exporter)) {
      shim.push({ exporter, name });
      continue;
    }
    return null;
  }
  return { stub, shim };
}

export function ssrNodeCompatPlugin() {
  let ssrBuild = false;
  let left = new Map(); // id → { name, by, kind }
  const jsonChecked = new Map();
  const badJson = (file) => {
    if (!jsonChecked.has(file)) jsonChecked.set(file, isBadJson(file));
    return jsonChecked.get(file);
  };
  const notFoundId = (name, by, kind) => {
    const id = `${NOT_FOUND}${createHash('sha1').update(`${by}\0${name}`).digest('hex').slice(0, 12)}`;
    left.set(id, { name, by, kind });
    return id;
  };
  const byOf = (importer) => (inDeps(importer) ? packageOf(importer) : 'the app');
  const leaveOut = (name, by, kind) => {
    if (kind === 'styles') return { code: 'module.exports = {};', moduleType: 'js' };
    const message = JSON.stringify(`Cannot find module '${name}'\nRequire stack:\n- ${by} (left out of the server bundle: ${kind})`);
    return {
      code: `module.exports = (() => { const e = new Error(${message}); e.code = 'MODULE_NOT_FOUND'; throw e; })();`,
      moduleType: 'js',
    };
  };

  async function buildLeavingOut(builder, environment) {
    const { root, logger } = environment.config;
    for (let attempt = 1; ; attempt++) {
      try {
        return await builder.build(environment);
      } catch (err) {
        const found = attempt <= MAX_REBUILDS ? culpritsOf(err, root) : null;
        const stub = found ? [...found.stub].filter(([file]) => !state.broken.has(file)) : [];
        const shim = found ? found.shim.filter(({ exporter, name }) => !state.shims.get(exporter)?.has(name)) : [];
        if (!stub.length && !shim.length) throw err;
        for (const [file, reason] of stub) {
          state.broken.set(file, reason);
          logger.warn(`[vibex-ssr-node-compat] ${inPackages(file)} cannot be bundled (${reason}) — building again without it`);
        }
        for (const { exporter, name } of shim) {
          if (!state.shims.has(exporter)) state.shims.set(exporter, new Set());
          state.shims.get(exporter).add(name);
          logger.warn(`[vibex-ssr-node-compat] ${inPackages(exporter)} has no export "${name}" on the server — undefined there, building again`);
        }
      }
    }
  }

  return {
    name: 'vibex-ssr-node-compat',
    apply: (_config, { command, isSsrBuild }) => command === 'build' && Boolean(isSsrBuild),
    config(_config, { isSsrBuild }) {
      if (isSsrBuild) return { define: { __dirname: 'import.meta.dirname', __filename: 'import.meta.filename' } };
    },
    configResolved(config) {
      ssrBuild = Boolean(config.build.ssr);
    },
    // Rebuild without the package files that failed to bundle.
    async buildApp(builder) {
      const environments = Object.values(builder.environments);
      if (!environments.some((environment) => !environment.isBuilt && environment.config.build.ssr)) return;
      state.broken.clear();
      state.shims.clear();
      for (const environment of environments) {
        if (environment.isBuilt) continue;
        if (environment.config.build.ssr) await buildLeavingOut(builder, environment);
        else await builder.build(environment);
      }
    },
    buildStart() {
      left = new Map();
    },
    resolveId: {
      order: 'pre', // before vite:resolve, which fails on what it cannot find
      async handler(source, importer, options) {
        if (!ssrBuild || !importer || source.startsWith('\0')) return null;
        importer = importer.split('?')[0];
        const fromDeps = inDeps(importer);
        if (/^[./]/.test(source) && /\.node$/.test(source)) return notFoundId(source, byOf(importer), 'native addon');
        if (!JS_KINDS.has(options?.kind)) return null;
        let resolved = null;
        let failure = null;
        try {
          resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        } catch (e) {
          failure = e;
        }
        if (resolved && !resolved.external) {
          const file = resolved.id.split('?')[0];
          if (state.broken.has(file)) return notFoundId(inPackages(file), packageOf(file), STYLE.test(file) ? 'styles' : 'cannot be bundled');
          if (inDeps(file) && /\.json$/i.test(file) && path.isAbsolute(file) && badJson(file)) return notFoundId(inPackages(file), packageOf(file), 'invalid JSON');
        }
        // Vite's stub for a missing optional peer throws without MODULE_NOT_FOUND.
        if (resolved && !(fromDeps && resolved.id.includes('optional-peer-dep'))) return resolved;
        // Missing in a package, or not available to Node in an installed one: left out.
        // The app's other errors (typos, missing files) still fail the build.
        if (fromDeps || (isBare(source) && isInstalled(source, importer))) {
          return notFoundId(source, byOf(importer), failure ? 'not available to Node' : 'not installed');
        }
        if (failure) throw failure;
        return null;
      },
    },
    load(id) {
      if (!ssrBuild) return null;
      if (id.startsWith(NOT_FOUND)) {
        const info = left.get(id);
        return info ? leaveOut(info.name, info.by, info.kind) : null;
      }
      const file = id.split('?')[0];
      if (!path.isAbsolute(file) || !inDeps(file)) return null;
      let kind = null;
      if (file.endsWith('.node')) kind = 'native addon';
      else if (!SOURCE.test(file) && isBinary(file)) kind = 'binary file';
      if (!kind) return null;
      left.set(id, { name: inPackages(file), by: packageOf(file), kind });
      return leaveOut(inPackages(file), packageOf(file), kind);
    },
    // Exports the app imports that a package's server build lacks: undefined.
    transform: {
      order: 'post',
      handler(code, id) {
        const names = ssrBuild && state.shims.get(id.split('?')[0]);
        if (!names) return null;
        let i = 0;
        const added = [...names].map((name) => {
          if (name === 'default') return 'export default undefined;';
          const local = `__vibexMissing${i++}`;
          const as = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
          return `const ${local} = undefined; export { ${local} as ${as} };`;
        });
        return { code: `${code}\n${added.join('\n')}\n`, map: null };
      },
    },
    buildEnd(error) {
      if (error) return;
      const byPackage = new Map();
      for (const { name, by, kind } of left.values()) {
        if (!byPackage.has(by)) byPackage.set(by, new Map());
        const kinds = byPackage.get(by);
        if (!kinds.has(kind)) kinds.set(kind, new Set());
        kinds.get(kind).add(name);
      }
      for (const [file, names] of state.shims) {
        const by = packageOf(file);
        if (!byPackage.has(by)) byPackage.set(by, new Map());
        byPackage.get(by).set('export undefined', new Set([...names].map((name) => `${inPackages(file)} "${name}"`)));
      }
      for (const [by, kinds] of byPackage) {
        const parts = [...kinds].map(([kind, set]) => {
          const names = [...set].sort();
          return `${kind}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3} more` : ''}`;
        });
        this.warn(`${by} — left out of the server bundle (${parts.join('; ')}). Requiring it there throws MODULE_NOT_FOUND, as on a server without it.`);
      }
    },
  };
}
