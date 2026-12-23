// Vendors React 19 and @excalidraw/excalidraw as browser ESM for the no-bundler
// renderer import map. React ships CommonJS only, and Excalidraw's published
// bundle externalizes React plus a few bare specifiers, so esbuild produces
// self-contained ESM files here. Runs after copy:renderer (which wipes vendor/).
const { build } = require('esbuild');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { createRequire } = require('node:module');

const root = join(__dirname, '..');
const vendorDir = join(root, 'dist', 'renderer', 'vendor');
const rootRequire = createRequire(join(root, 'package.json'));

// React ships CommonJS; `export *` would not produce static ESM named exports
// for the browser's module linker. Enumerate each module's real exports and
// re-export them explicitly via destructuring.
function namedEntry(specifier) {
  const mod = rootRequire(specifier);
  const names = Object.keys(mod).filter((key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key));
  return `import M from '${specifier}';\nexport default M;\nexport const { ${names.join(', ')} } = M;\n`;
}

// CJS builds call require('react') at runtime; esbuild cannot hoist that into a
// static ESM import when react is external. Provide a require shim backed by
// static relative imports of the already-vendored React modules.
function requireShimBanner(imports) {
  const lines = imports.map(([local, file]) => `import * as ${local} from '${file}';`);
  const cases = imports.map(([local, , moduleId]) => `if (id === '${moduleId}') return ${local}.default ?? ${local};`).join('\n  ');
  return [
    ...lines,
    `globalThis.require = (id) => {\n  ${cases}\n  throw new Error('Unsupported vendor require: ' + id);\n};`,
    '',
  ].join('\n');
}

const common = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
};

// esbuild's `external: ['react']` also externalizes subpaths such as
// react/jsx-runtime, which the import map must resolve to real bundles.
// This plugin externalizes only the exact specifiers listed.
function exactExternalPlugin(exactSpecifiers) {
  return {
    name: 'exact-external',
    setup(pluginBuild) {
      for (const specifier of exactSpecifiers) {
        pluginBuild.onResolve({ filter: new RegExp(`^${specifier.replace('/', '\\/')}$`) }, () => ({
          path: specifier,
          external: true,
        }));
      }
    },
  };
}

async function main() {
  mkdirSync(vendorDir, { recursive: true });

  // React core: self-contained ESM with named exports from the CJS build.
  await build({
    ...common,
    stdin: {
      contents: namedEntry('react'),
      resolveDir: root,
      sourcefile: 'react-vendor-entry.js',
    },
    outfile: join(vendorDir, 'react.js'),
  });

  await build({
    ...common,
    stdin: {
      contents: namedEntry('react/jsx-runtime'),
      resolveDir: root,
      sourcefile: 'react-jsx-runtime-vendor-entry.js',
    },
    plugins: [exactExternalPlugin(['react'])],
    outfile: join(vendorDir, 'react-jsx-runtime.js'),
  });

  await build({
    ...common,
    stdin: {
      contents: namedEntry('react-dom'),
      resolveDir: root,
      sourcefile: 'react-dom-vendor-entry.js',
    },
    plugins: [exactExternalPlugin(['react', './react.js'])],
    banner: { js: requireShimBanner([['__vendorReact', './react.js', 'react']]) },
    outfile: join(vendorDir, 'react-dom.js'),
  });

  await build({
    ...common,
    stdin: {
      contents: namedEntry('react-dom/client'),
      resolveDir: root,
      sourcefile: 'react-dom-client-vendor-entry.js',
    },
    plugins: [exactExternalPlugin(['react', 'react-dom', './react.js', './react-dom.js'])],
    banner: { js: requireShimBanner([['__vendorReact', './react.js', 'react'], ['__vendorReactDom', './react-dom.js', 'react-dom']]) },
    outfile: join(vendorDir, 'react-dom-client.js'),
  });

  // Excalidraw: bundle every runtime dependency (roughjs, jotai, radix, pica,
  // locales, ...) into one ESM file; React stays external via the import map.
  // The CSS import emits excalidraw.css plus hashed font assets next to it.
  await build({
    ...common,
    stdin: {
      contents: [
        "export * from '@excalidraw/excalidraw';",
        "import '@excalidraw/excalidraw/index.css';",
        '',
      ].join('\n'),
      resolveDir: root,
      sourcefile: 'excalidraw-vendor-entry.js',
    },
    plugins: [exactExternalPlugin(['react', 'react-dom', 'react/jsx-runtime', './react.js', './react-dom.js'])],
    banner: { js: requireShimBanner([['__vendorReact', './react.js', 'react'], ['__vendorReactDom', './react-dom.js', 'react-dom']]) },
    conditions: ['production'],
    outfile: join(vendorDir, 'excalidraw.js'),
    loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file', '.otf': 'file' },
    assetNames: 'excalidraw-assets/[name]-[hash]',
  });

  console.log('Excalidraw vendor bundle written to dist/renderer/vendor');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});