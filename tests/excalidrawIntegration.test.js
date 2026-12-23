const assert = require('node:assert/strict');
const { readFile, access } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

async function readSource(relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

test('excalidraw dialog saves PNGs with the editable scene embedded', async () => {
  const source = await readSource('src/renderer/components/excalidrawDialog.ts');
  assert.match(source, /export function openExcalidrawDialog/);
  assert.match(source, /exportEmbedScene: true/);
  assert.match(source, /mimeType: 'image\/png'/);
  assert.match(source, /export function hasEmbeddedExcalidrawScene/);
  assert.match(source, /application\/vnd\.excalidraw\+json/);
  assert.match(source, /export async function restoreExcalidrawScene/);
  assert.match(source, /loadFromBlob\(blob, null, null\)/);
  // The dialog must not offer share/export/collaboration surfaces.
  assert.match(source, /export: false/);
  assert.match(source, /saveAsImage: false/);
  assert.match(source, /loadScene: false/);
});

test('rich text slash menu exposes /excalidraw and wires the dialog callbacks', async () => {
  const source = await readSource('src/renderer/components/notesRichTextEditor.ts');
  assert.match(source, /onRequestExcalidraw: \(position\?: number\) => void/);
  assert.match(source, /onEditExcalidrawImage: \(reference: NoteImageReference, bytes: Uint8Array, position: number\) => void/);
  assert.match(source, /title: 'Excalidraw'/);
  assert.match(source, /requestExcalidraw\(range\.from\)/);
  assert.match(source, /excalidraw: 'pencil'/);
  // Double-click re-editing is lazy-loaded and only triggers for embedded scenes.
  assert.match(source, /dom\.addEventListener\('dblclick', handleDblClick\)/);
  assert.match(source, /await import\('\.\/excalidrawDialog\.js'\)/);
  assert.match(source, /hasEmbeddedExcalidrawScene\(result\.bytes\)/);
  assert.match(source, /public updateImageAt\(position: number, value: NoteImageReference\): boolean/);
  assert.match(source, /tr\.setNodeMarkup\(position, undefined, \{ \.\.\.node\.attrs, \.\.\.reference \}\)/);
});

test('notes page inserts drawings through the image pipeline and replaces nodes in place', async () => {
  const source = await readSource('src/renderer/pages/notesPage.ts');
  assert.match(source, /onRequestExcalidraw: \(position\) =>/);
  assert.match(source, /onEditExcalidrawImage: \(_reference, bytes, position\) =>/);
  assert.match(source, /private async openExcalidrawForInsert/);
  assert.match(source, /private async openExcalidrawForEdit/);
  assert.match(source, /private async replaceExcalidrawImage/);
  assert.match(source, /new File\(\[blob\], 'excalidraw-drawing\.png', \{ type: 'image\/png' \}\)/);
  assert.match(source, /this\.uploadImageFile\(file, position\)/);
  assert.match(source, /this\.richTextEditor\.updateImageAt\(position, result\.reference\)/);
  assert.match(source, /await import\('\.\.\/components\/excalidrawDialog\.js'\)/);
});

test('renderer build vendors React and Excalidraw for the import map', async () => {
  const script = await readSource('scripts/build-excalidraw-vendor.cjs');
  assert.match(script, /react-dom\/client/);
  assert.match(script, /@excalidraw\/excalidraw\/index\.css/);
  assert.match(script, /conditions: \['production'\]/);

  const copyScript = await readSource('scripts/copy-renderer.cjs');
  assert.match(copyScript, /'@excalidraw\/excalidraw': '\.\/vendor\/excalidraw\.js'/);
  assert.match(copyScript, /'react-dom\/client': '\.\/vendor\/react-dom-client\.js'/);

  const html = await readSource('src/renderer/index.html');
  assert.match(html, /<link rel="stylesheet" href="\.\/vendor\/excalidraw\.css" \/>/);

  const packageJson = JSON.parse(await readSource('package.json'));
  assert.match(packageJson.scripts.build, /build:excalidraw-vendor/);
  assert.ok(packageJson.dependencies['@excalidraw/excalidraw']);

  // Build artifacts (pnpm test builds before running the suite).
  for (const artifact of [
    'dist/renderer/vendor/excalidraw.js',
    'dist/renderer/vendor/excalidraw.css',
    'dist/renderer/vendor/react.js',
    'dist/renderer/vendor/react-dom.js',
    'dist/renderer/vendor/react-dom-client.js',
    'dist/renderer/vendor/react-jsx-runtime.js',
  ]) {
    await access(path.join(root, artifact));
  }
  const builtHtml = await readSource('dist/renderer/index.html');
  assert.match(builtHtml, /"@excalidraw\/excalidraw": "\.\/vendor\/excalidraw\.js"/);
  assert.match(builtHtml, /"react": "\.\/vendor\/react\.js"/);
});

test('excalidraw dialog styles provide a fullscreen overlay above the app shell', async () => {
  const styles = await readSource('src/renderer/styles.css');
  assert.match(styles, /\.excalidraw-dialog-overlay \{[^}]*position: fixed;[^}]*inset: 0;/s);
  assert.match(styles, /\.excalidraw-dialog-canvas \{[^}]*flex: 1;/s);
  assert.match(styles, /\.excalidraw-dialog-actions \{[^}]*position: absolute;/s);
  assert.doesNotMatch(styles, /\.excalidraw-dialog-canvas div:has\(\+ \.dropdown-menu-group\)/);
});

test('library browse is bridged through a dedicated Electron window and installs via IPC', async () => {
  const bridge = await readSource('src/main/core/excalidrawLibraryBridge.ts');
  assert.match(bridge, /libraries\.excalidraw\.com/);
  assert.match(bridge, /excalidrawLibraryPreload\.js/);
  assert.match(bridge, /sandbox: true/);
  assert.match(bridge, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  const preload = await readSource('src/main/core/excalidrawLibraryPreload.ts');
  assert.match(preload, /a\.install-library/);
  assert.match(preload, /addLibrary/);
  assert.match(preload, /ipcRenderer\.send/);
  const dialog = await readSource('src/renderer/components/excalidrawDialog.ts');
  assert.match(dialog, /excalidrawBrowseLibraries/);
  assert.match(dialog, /onExcalidrawLibraryInstall/);
  assert.match(dialog, /loadLibraryFromBlob/);
  assert.match(dialog, /updateLibrary/);
  const main = await readSource('src/main/core/main.ts');
  assert.match(main, /registerExcalidrawLibraryBridge\(\)/);
  const types = await readSource('src/shared/types.ts');
  assert.match(types, /excalidrawBrowseLibraries: \(url: string\) => Promise<boolean>/);
  assert.match(types, /onExcalidrawLibraryInstall/);
});
